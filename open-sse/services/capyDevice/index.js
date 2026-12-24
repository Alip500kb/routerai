// Headless Capy device controller.
//
// Wires the enrolled device credentials, the tunnel client, the workspace
// registry and the invoke router into one start/stop unit. State lives on
// globalThis so every Next.js route chunk (and custom-server.js) shares the
// same tunnel instance inside the server process.

import os from "node:os";
import WebSocket from "ws";
import { CapyDeviceTunnel } from "./tunnel.js";
import { WorkspaceRegistry } from "./workspace.js";
import { createInvokeRouter } from "./invoke.js";
import { runProcessHandler } from "./handlers-process.js";
import { runFileHandler } from "./handlers-files.js";
import { readDeviceCredentials, setTunnelController } from "./enroll.js";

const TUNNEL_URL =
  process.env.CAPY_DEVICE_TUNNEL_URL || "wss://device-tunnel-production.cloud.capy.ai/tunnel";

function deviceState() {
  if (!globalThis.__xrouterCapyDevice) {
    globalThis.__xrouterCapyDevice = {
      tunnel: null,
      registry: null,
      router: null,
      state: "stopped",
      lastError: null,
      startedAt: null,
      mode: null,
    };
  }
  return globalThis.__xrouterCapyDevice;
}

async function runHandler({ handler, params, cwd, workspaceRoot }) {
  const processResult = await runProcessHandler({ handler, params, cwd, workspaceRoot });
  if (processResult !== null && processResult !== undefined) return processResult;
  const fileResult = await runFileHandler({ handler, params, cwd, workspaceRoot });
  if (fileResult !== null && fileResult !== undefined) return fileResult;
  return { kind: "error", message: `unsupported handler: ${handler}` };
}

function buildHello(creds, registry) {
  return {
    deviceId: creds.deviceId,
    hostname: creds.hostname || os.hostname(),
    os: process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux",
    workspaces: [],
    worktreeBase: registry.worktreeBase,
    clientVersion: "0.13.2",
    drive: false,
    desktop: false,
  };
}

function resolveDeviceMode(mode = null) {
  if (mode === "local" || mode === "forward") return mode;
  const env = String(process.env.CAPY_DEVICE_MODE || "").trim().toLowerCase();
  if (env === "local") return "local";
  return "forward";
}

export function getHeadlessDeviceState() {
  const st = deviceState();
  return {
    state: st.tunnel?.state || st.state || "stopped",
    lastError: st.lastError || null,
    worktrees: st.registry ? st.registry.roots() : [],
  };
}

export async function startHeadlessDevice({ log = null, mode = null } = {}) {
  const st = deviceState();
  if (st.tunnel && ["connecting", "connected", "ready"].includes(st.tunnel.state)) {
    return { ok: true, state: st.tunnel.state };
  }
  const creds = readDeviceCredentials();
  if (!creds?.deviceId || !creds?.deviceToken) {
    st.state = "not-enrolled";
    return { ok: false, state: "not-enrolled" };
  }

  const resolvedMode = resolveDeviceMode(mode);
  const logFn = (message) => {
    if (log?.info) log.info(`[capy-device] ${message}`);
  };
  logFn.warn = (message) => {
    if (log?.warn) log.warn(message);
  };
  logFn.info = (message) => {
    if (log?.info) log.info(message);
  };
  const registry = new WorkspaceRegistry({ log: logFn });
  const tunnel = new CapyDeviceTunnel({
    url: TUNNEL_URL,
    token: creds.deviceToken,
    hello: buildHello(creds, registry),
    WebSocketImpl: WebSocket,
    log: logFn,
  });
  const router = createInvokeRouter({ registry, tunnel, runHandler, log: logFn, mode: resolvedMode });

  tunnel.on("open", (frame) => {
    logFn(`open stream=${frame.streamId} ${frame.method || "GET"} ${frame.path || ""} frame=${JSON.stringify(frame).slice(0, 600)}`);
    router.handleOpen(frame);
  });
  tunnel.on("data", ({ streamId, bytes }) => router.handleData(streamId, bytes));
  tunnel.on("close", ({ streamId }) => {
    logFn(`close frame stream=${streamId}`);
    Promise.resolve(router.handleClose(streamId))
      .then((response) => {
        if (response) logFn(`stream=${streamId} -> ${response.status} body=${JSON.stringify(response.body).slice(0, 400)}`);
      })
      .catch((err) => {
        logFn.warn(`close handler failed: ${err?.message || err}`);
      });
  });
  tunnel.on("reset", ({ streamId, reason }) => {
    logFn(`reset stream=${streamId} reason=${reason || ""}`);
    router.handleReset(streamId);
  });
  tunnel.on("response", (frame) => {
    logFn(`response stream=${frame.streamId} status=${frame.status}`);
  });
  tunnel.on("state", (state) => {
    st.state = state;
    if (state === "ready") st.lastError = null;
    logFn(`tunnel state: ${state}`);
  });
  tunnel.on("session-config", () => {
    st.lastError = null;
    logFn("session-config received");
  });

  st.tunnel = tunnel;
  st.registry = registry;
  st.router = router;
  st.mode = resolvedMode;
  st.state = "connecting";
  st.lastError = null;
  st.startedAt = Date.now();
  tunnel.connect();
  return { ok: true, state: tunnel.state };
}

export function stopHeadlessDevice() {
  const st = deviceState();
  if (st.tunnel) {
    try {
      st.tunnel.close();
    } catch {
      /* already closed */
    }
  }
  st.tunnel = null;
  st.router = null;
  st.state = "stopped";
  return { ok: true, state: "stopped" };
}

export function ensureHeadlessDeviceStarted({ log = null } = {}) {
  const st = deviceState();
  if (st.tunnel) return;
  const creds = readDeviceCredentials();
  if (!creds?.deviceId || !creds?.deviceToken) return;
  startHeadlessDevice({ log }).catch((err) => {
    st.lastError = err?.message || String(err);
    log?.warn?.(`[capy-device] auto-start failed: ${st.lastError}`);
  });
}

export function installHeadlessDeviceController({ log = null } = {}) {
  setTunnelController({
    start: async () => {
      await startHeadlessDevice({ log });
    },
    stop: async () => {
      stopHeadlessDevice();
    },
    status: () => getHeadlessDeviceState(),
  });
  return { log };
}
