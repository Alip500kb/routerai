import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const createdConnections = [];
let tmpRoot;

vi.mock("@/models", () => ({
  createProviderConnection: vi.fn(async (data) => {
    createdConnections.push(data);
    return { id: "conn-1", ...data };
  }),
  getProviderConnectionById: vi.fn(async () => null),
  updateProviderConnection: vi.fn(async (id, data) => ({ id, ...data })),
}));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: vi.fn(async () => "cli-token-test"),
}));

vi.mock("../../src/lib/oauth/services/capyProtocolHandler.js", () => ({
  CAPY_OAUTH_REDIRECT_URL: "capy://app/",
  ensureCapyProtocolHandler: vi.fn(() => ({ registered: true })),
}));

vi.mock("../../src/lib/oauth/services/capyBrowserWindow.js", () => ({
  openCapyLoginWindow: vi.fn(() => ({ opened: true, browser: "brave-browser" })),
}));

vi.mock("open-sse/services/capyDevice/enroll.js", () => ({
  readDeviceCredentials: vi.fn(() => ({ deviceId: "device_local", orgId: "org_1" })),
}));

let mod;

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-capy-oauth-"));
  process.env.DATA_DIR = path.join(tmpRoot, "data");
  mod = await import("../../src/lib/oauth/services/capy.js");
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("Capy browser OAuth (Clerk native-client flow)", () => {
  const requests = [];

  beforeEach(() => {
    requests.length = 0;
    createdConnections.length = 0;
    globalThis.fetch = vi.fn(async (url, init = {}) => {
      const href = String(url);
      const headers = init.headers || {};
      requests.push({ url: href, method: init.method || "GET", headers, body: init.body });
      if (href.includes("/v1/client/sign_ins") && (init.method || "GET") === "POST") {
        return jsonResponse(
          {
            response: {
              id: "sia_test",
              status: "needs_identifier",
              first_factor_verification: {
                status: "unverified",
                external_verification_redirect_url: "https://accounts.google.com/o/oauth2/auth?state=abc",
              },
            },
          },
          { headers: { Authorization: "client-jwt-1" } }
        );
      }
      if (href.includes("/v1/client/sign_ins/sia_test")) {
        return jsonResponse(
          {
            response: {
              id: "sia_test",
              status: "complete",
              created_session_id: "sess_1",
              first_factor_verification: { status: "verified" },
            },
            client: { sessions: [{ id: "sess_1", user: { id: "user_1" } }] },
          },
          { headers: { Authorization: "client-jwt-2" } }
        );
      }
      if (href.includes("/v1/client/sessions/sess_1/tokens")) {
        return jsonResponse({ jwt: "session-jwt-1" });
      }
      if (href.endsWith("/app/me")) {
        return jsonResponse({ id: "user_1", email: "user@example.com", firstName: "Capy" });
      }
      if (href.endsWith("/app/organizations")) {
        return jsonResponse([{ id: "org_1", name: "Org" }]);
      }
      if (href.endsWith("/app/orgs/org_1/devices")) {
        return jsonResponse([
          { id: "device_desktop", hostname: "fedora", connected: true },
          { id: "device_local", hostname: "xrouter", connected: true },
        ]);
      }
      if (href.includes("/devices/device_local/worktrees")) {
        return jsonResponse({ entries: [{ state: "active", root: "/home/u/.capy/worktrees/jam_1" }] });
      }
      if (href.includes("/app/models")) {
        return jsonResponse([{ id: "m1" }]);
      }
      return jsonResponse({ errors: [{ message: "unexpected" }] }, { status: 500 });
    });
  });

  it("starts the sign-in with native query params, Origin capy://app and reads the rotated client token from Authorization", async () => {
    const result = await mod.startCapyBrowserLogin({ origin: "http://localhost:20128" });
    expect(result.ok).toBe(true);
    expect(result.signInId).toBe("sia_test");
    expect(result.windowOpened).toBe(true);
    expect(result.redirectUrl).toBe("capy://app/");

    const signIn = requests.find((r) => r.url.includes("/v1/client/sign_ins"));
    expect(signIn).toBeTruthy();
    expect(signIn.url).toContain("_is_native=1");
    expect(signIn.url).toContain("__clerk_api_version=");
    expect(signIn.url).toContain("_clerk_js_version=");
    expect(signIn.headers.Origin).toBe("capy://app");
    expect(signIn.headers.Cookie).toBeUndefined();
    expect(signIn.headers.Authorization).toBeUndefined();
    expect(signIn.body).toContain("strategy=oauth_google");
    expect(signIn.body).toContain("redirect_url=capy%3A%2F%2Fapp%2F");

    const pending = JSON.parse(fs.readFileSync(path.join(tmpRoot, "data", "capy-oauth-pending.json"), "utf8"));
    expect(pending.clientJwt).toBe("client-jwt-1");
    expect(pending.status).toBe("pending");
  });

  it("completes the login with a Bearer reload, mints with the __client cookie and prefers xrouter's headless device", async () => {
    await mod.startCapyBrowserLogin({ origin: "http://localhost:20128" });
    requests.length = 0;
    const result = await mod.completeCapyBrowserLogin({
      rotatingTokenNonce: "nonce-1",
      clerkStatus: "complete",
      clerkErrorCode: null,
    });
    expect(result.success).toBe(true);

    const reload = requests.find((r) => r.url.includes("/v1/client/sign_ins/sia_test"));
    expect(reload).toBeTruthy();
    expect(reload.url).toContain("rotating_token_nonce=nonce-1");
    expect(reload.url).toContain("_is_native=1");
    expect(reload.headers.Origin).toBe("capy://app");
    expect(reload.headers.Authorization).toBe("Bearer client-jwt-1");
    expect(reload.headers.Cookie).toBeUndefined();

    const mint = requests.find((r) => r.url.includes("/v1/client/sessions/sess_1/tokens"));
    expect(mint).toBeTruthy();
    expect(mint.url).not.toContain("_is_native");
    expect(mint.headers.Origin).toBe("https://capy.ai");
    expect(mint.headers.Cookie).toBe("__client=client-jwt-2");
    expect(mint.headers.Authorization).toBeUndefined();

    expect(createdConnections).toHaveLength(1);
    const conn = createdConnections[0];
    expect(conn.provider).toBe("capy");
    expect(conn.authType).toBe("oauth");
    expect(conn.accessToken).toBe("client-jwt-2");
    expect(conn.providerSpecificData.sessionId).toBe("sess_1");
    expect(conn.providerSpecificData.deviceId).toBe("device_local");
    expect(conn.providerSpecificData.worktreeRoot).toBe("/home/u/.capy/worktrees/jam_1");
    expect(conn.providerSpecificData.authMethod).toBe("browser-oauth");
  });

  it("reports the Clerk error code from the callback instead of a generic failure", async () => {
    await mod.startCapyBrowserLogin({ origin: "http://localhost:20128" });
    await expect(
      mod.completeCapyBrowserLogin({
        rotatingTokenNonce: null,
        clerkStatus: "failed",
        clerkErrorCode: "oauth_token_exchange_error",
      })
    ).rejects.toThrow("Login Google gagal (oauth_token_exchange_error)");
  });

  it("reloads the sign-in attempt to report the real reason when Clerk sends no error code", async () => {
    await mod.startCapyBrowserLogin({ origin: "http://localhost:20128" });
    const baseFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).includes("/v1/client/sign_ins/sia_test")) {
        return jsonResponse({
          response: {
            id: "sia_test",
            status: "needs_identifier",
            first_factor_verification: {
              status: "failed",
              error: { code: "action_blocked", long_message: "Blocked by sign-in protection" },
            },
          },
        });
      }
      return baseFetch(url, init);
    });
    await expect(
      mod.completeCapyBrowserLogin({
        rotatingTokenNonce: null,
        clerkStatus: "failed",
        clerkErrorCode: null,
      })
    ).rejects.toThrow("Login Google gagal (Blocked by sign-in protection)");
  });
});
