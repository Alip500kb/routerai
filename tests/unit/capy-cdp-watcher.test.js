import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let mod;
let tmpRoot;

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-capy-cdp-"));
  process.env.DATA_DIR = path.join(tmpRoot, "data");
  mod = await import("../../src/lib/oauth/services/capyCdpWatcher.js");
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("parseCapyDeepLink", () => {
  it("extracts the Clerk callback params from a capy://app/ deep link", () => {
    expect(mod.parseCapyDeepLink("capy://app/?__clerk_status=complete&rotating_token_nonce=abc123")).toEqual({
      rotatingTokenNonce: "abc123",
      clerkStatus: "complete",
      clerkErrorCode: null,
    });
    expect(mod.parseCapyDeepLink("capy://app/?__clerk_status=failed&__clerk_error_code=external_account_exists")).toEqual({
      rotatingTokenNonce: null,
      clerkStatus: "failed",
      clerkErrorCode: "external_account_exists",
    });
  });

  it("ignores non-Capy URLs and deep links without callback params", () => {
    expect(mod.parseCapyDeepLink("https://capy.ai/?__clerk_status=complete")).toBeNull();
    expect(mod.parseCapyDeepLink("capy://app/")).toBeNull();
    expect(mod.parseCapyDeepLink("capy://app/some/path")).toBeNull();
    expect(mod.parseCapyDeepLink("capy://other/?__clerk_status=complete")).toBeNull();
    expect(mod.parseCapyDeepLink(null)).toBeNull();
  });
});

describe("waitForDevToolsPort", () => {
  it("reads the port and websocket path from DevToolsActivePort", async () => {
    const dir = path.join(tmpRoot, "profile-a");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "DevToolsActivePort"), "9222\n/devtools/browser/abc\n");
    const result = await mod.waitForDevToolsPort(dir, { timeoutMs: 500 });
    expect(result).toEqual({ port: 9222, wsPath: "/devtools/browser/abc" });
  });

  it("returns null when the file never appears", async () => {
    const result = await mod.waitForDevToolsPort(path.join(tmpRoot, "missing"), { timeoutMs: 120, intervalMs: 20 });
    expect(result).toBeNull();
  });
});

const waitFor = async (check, timeoutMs = 1000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("waitFor timeout");
};

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.responders = {
      "Target.getTargets": () => ({ targetInfos: [{ type: "page", targetId: "page-1" }] }),
      "Target.attachToTarget": () => ({ sessionId: "sess-1" }),
      "Network.enable": () => ({}),
      "Fetch.enable": () => ({}),
      "Target.setDiscoverTargets": () => ({}),
    };
    FakeWebSocket.instances.push(this);
  }
  send(data) {
    const msg = JSON.parse(data);
    this.sent.push(msg);
    const responder = this.responders[msg.method];
    const result = responder ? responder(msg.params) : {};
    if (result !== undefined) queueMicrotask(() => this.receive({ id: msg.id, result }));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(msg) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}
FakeWebSocket.instances = [];

describe("watchCapyLoginWindow", () => {
  it("captures the oauth_callback redirect and fulfills it with a success page", async () => {
    FakeWebSocket.instances = [];
    const deepLinks = [];
    const watcher = mod.watchCapyLoginWindow({
      profileDir: "/tmp/profile",
      onDeepLink: (params) => deepLinks.push(params),
      WebSocketImpl: FakeWebSocket,
      waitForPort: async () => ({ port: 9222, wsPath: "/devtools/browser/abc" }),
    });
    const ws = await waitFor(() => FakeWebSocket.instances[0]?.onopen && FakeWebSocket.instances[0]);
    expect(ws.url).toBe("ws://127.0.0.1:9222/devtools/browser/abc");
    ws.open();
    const ready = await watcher.ready;
    expect(ready).toEqual({ attached: true });

    const attach = ws.sent.find((m) => m.method === "Target.attachToTarget");
    expect(attach.params).toEqual({ targetId: "page-1", flatten: true });
    const fetchEnable = ws.sent.find((m) => m.method === "Fetch.enable");
    expect(fetchEnable.sessionId).toBe("sess-1");
    expect(fetchEnable.params.patterns[0].requestStage).toBe("Response");
    expect(fetchEnable.params.patterns[0].urlPattern).toContain("oauth_callback");

    ws.receive({
      method: "Fetch.requestPaused",
      sessionId: "sess-1",
      params: {
        requestId: "req-1",
        responseStatusCode: 303,
        responseHeaders: [{ name: "Location", value: "capy://app/?__clerk_status=complete&rotating_token_nonce=nonce-1" }],
      },
    });
    const done = await watcher.done;
    expect(done).toEqual({
      captured: true,
      deepLink: { rotatingTokenNonce: "nonce-1", clerkStatus: "complete", clerkErrorCode: null },
    });
    expect(deepLinks).toEqual([{ rotatingTokenNonce: "nonce-1", clerkStatus: "complete", clerkErrorCode: null }]);
    const fulfill = ws.sent.find((m) => m.method === "Fetch.fulfillRequest");
    expect(fulfill.params.requestId).toBe("req-1");
    expect(fulfill.params.responseCode).toBe(200);
    expect(Buffer.from(fulfill.params.body, "base64").toString("utf8")).toContain("Login Capy berhasil");
  });

  it("lets non-redirect oauth_callback responses continue", async () => {
    FakeWebSocket.instances = [];
    const watcher = mod.watchCapyLoginWindow({
      profileDir: "/tmp/profile",
      onDeepLink: () => {},
      WebSocketImpl: FakeWebSocket,
      waitForPort: async () => ({ port: 9222, wsPath: "/devtools/browser/abc" }),
    });
    const ws = await waitFor(() => FakeWebSocket.instances[0]?.onopen && FakeWebSocket.instances[0]);
    ws.open();
    await watcher.ready;
    ws.receive({
      method: "Fetch.requestPaused",
      sessionId: "sess-1",
      params: { requestId: "req-2", responseStatusCode: 403, responseHeaders: [] },
    });
    await waitFor(() => ws.sent.find((m) => m.method === "Fetch.continueResponse"));
    const cont = ws.sent.find((m) => m.method === "Fetch.continueResponse");
    expect(cont.params).toEqual({ requestId: "req-2" });
    watcher.close();
    expect(await watcher.done).toEqual({ captured: false, reason: "closed" });
  });

  it("reports no-devtools-port when the port file never appears", async () => {
    const watcher = mod.watchCapyLoginWindow({
      profileDir: "/tmp/profile",
      WebSocketImpl: FakeWebSocket,
      waitForPort: async () => null,
    });
    expect(await watcher.ready).toEqual({ attached: false, reason: "no-devtools-port" });
    watcher.close();
  });
});
