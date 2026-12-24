// Chrome DevTools Protocol watcher for the dedicated Capy login window.
//
// The login window is a Chromium app window launched with
// --remote-debugging-port=0. We attach to its page targets and pause the Clerk
// OAuth callback response (Fetch domain, Response stage). When Clerk answers
// with a 3xx redirect to the allowlisted `capy://app/` deep link, we read the
// rotating_token_nonce from the Location header, hand it to onDeepLink, and
// fulfill the request with a small "login complete" page so the browser never
// follows the custom-scheme redirect (no external-protocol dialog and no OS
// protocol handler needed).

import fs from "node:fs";
import path from "node:path";

export const CAPY_CALLBACK_PATTERN = "*clerk.capy.ai/v1/oauth_callback*";

const SUCCESS_PAGE = `<!doctype html>
<html lang="id"><head><meta charset="utf-8" /><title>Login Capy berhasil</title>
<style>body{font-family:system-ui,sans-serif;background:#0b0b0d;color:#f5f5f7;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}.card{max-width:360px;padding:28px;border-radius:16px;background:#17171a;border:1px solid #2a2a2f;text-align:center}h1{font-size:18px;margin:0 0 8px;color:#4ade80}p{font-size:13px;color:#a1a1aa;margin:0}</style></head>
<body><div class="card"><h1>Login Capy berhasil</h1><p>Jendela ini akan tertutup otomatis. Kembali ke dashboard xrouter.</p></div></body></html>`;

/**
 * Parse the query params of a `capy://app/...` deep link. Returns null when
 * the URL is not a Capy deep link or carries no OAuth callback params.
 */
export function parseCapyDeepLink(url) {
  if (typeof url !== "string" || !/^capy:\/\/app(\/|\?|$)/i.test(url)) return null;
  const queryIndex = url.indexOf("?");
  if (queryIndex === -1) return null;
  const params = new URLSearchParams(url.slice(queryIndex + 1));
  const rotatingTokenNonce = params.get("rotating_token_nonce");
  const clerkStatus = params.get("__clerk_status");
  const clerkErrorCode = params.get("__clerk_error_code");
  if (!rotatingTokenNonce && !clerkStatus && !clerkErrorCode) return null;
  return { rotatingTokenNonce, clerkStatus, clerkErrorCode };
}

/**
 * Read the DevTools port/path Chromium writes to <profile>/DevToolsActivePort.
 */
export async function waitForDevToolsPort(profileDir, {
  timeoutMs = 15000,
  intervalMs = 150,
  fsImpl = fs,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const file = path.join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const lines = String(fsImpl.readFileSync(file, "utf8")).trim().split(/\r?\n/);
      const port = Number(lines[0]);
      if (port > 0 && lines[1]) return { port, wsPath: lines[1] };
    } catch {
      /* not written yet */
    }
    await sleep(intervalMs);
  }
  return null;
}

/**
 * Attach to the login window over CDP and resolve once the OAuth callback
 * redirect is captured (or the watcher stops).
 */
export function watchCapyLoginWindow({
  profileDir,
  onDeepLink,
  callbackPattern = CAPY_CALLBACK_PATTERN,
  timeoutMs = 15 * 60 * 1000,
  WebSocketImpl = globalThis.WebSocket,
  waitForPort = waitForDevToolsPort,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  let ws = null;
  let stopped = false;
  let timer = null;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const sessions = new Set();
  const pending = new Map();
  let msgId = 0;

  const send = (method, params = {}, sessionId) => {
    if (!ws || ws.readyState !== 1) return Promise.resolve(null);
    const id = ++msgId;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      try {
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch {
        pending.delete(id);
        resolve(null);
      }
    });
  };

  const stop = (result) => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeoutFn(timer);
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
    resolveDone(result);
  };

  const attachToPage = async (targetId) => {
    if (stopped || !targetId || sessions.has(targetId)) return;
    sessions.add(targetId);
    const attached = await send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = attached?.result?.sessionId;
    if (!sessionId) return;
    await send("Network.enable", {}, sessionId);
    await send("Fetch.enable", {
      patterns: [{ urlPattern: callbackPattern, requestStage: "Response" }],
    }, sessionId);
  };

  const handlePaused = async (params, sessionId) => {
    const status = Number(params?.responseStatusCode || 0);
    const headers = Array.isArray(params?.responseHeaders) ? params.responseHeaders : [];
    const locationHeader = headers.find((h) => String(h?.name || "").toLowerCase() === "location");
    const location = locationHeader?.value || "";
    const deepLink = status >= 300 && status < 400 ? parseCapyDeepLink(location) : null;
    if (!deepLink) {
      await send("Fetch.continueResponse", { requestId: params.requestId }, sessionId);
      return;
    }
    await send("Fetch.fulfillRequest", {
      requestId: params.requestId,
      responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
      body: Buffer.from(SUCCESS_PAGE).toString("base64"),
    }, sessionId);
    try {
      await onDeepLink?.(deepLink);
    } catch {
      /* pending status records the failure */
    }
    stop({ captured: true, deepLink });
  };

  const start = async () => {
    if (typeof WebSocketImpl !== "function") return { attached: false, reason: "no-websocket" };
    const devtools = await waitForPort(profileDir);
    if (!devtools) return { attached: false, reason: "no-devtools-port" };
    if (stopped) return { attached: false, reason: "stopped" };
    ws = new WebSocketImpl(`ws://127.0.0.1:${devtools.port}${devtools.wsPath}`);
    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
      } catch {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
        return;
      }
      if (msg.method === "Fetch.requestPaused") {
        handlePaused(msg.params, msg.sessionId);
        return;
      }
      if (msg.method === "Target.targetCreated" || msg.method === "Target.targetInfoChanged") {
        const info = msg.params?.targetInfo;
        if (info?.type === "page") attachToPage(info.targetId);
      }
    };
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("cdp-websocket-error"));
    });
    if (stopped) return { attached: false, reason: "stopped" };
    timer = setTimeoutFn(() => stop({ captured: false, reason: "timeout" }), timeoutMs);
    const targets = await send("Target.getTargets");
    for (const info of targets?.result?.targetInfos || []) {
      if (info?.type === "page") await attachToPage(info.targetId);
    }
    await send("Target.setDiscoverTargets", { discover: true });
    return { attached: true };
  };

  const ready = start().catch((err) => ({ attached: false, reason: err?.message || String(err) }));
  return {
    ready,
    done,
    close: () => stop({ captured: false, reason: "closed" }),
  };
}
