// Capy OAuth — browser-tab login via Clerk (no Capy desktop app required).
//
// Capy has no public API key: the web/desktop app signs in through Clerk
// (https://clerk.capy.ai) and calls https://api.capy.ai/app/* with a 60 s
// session JWT minted from the Clerk session. This service runs the same
// browser OAuth flow from xrouter:
//
//   1. POST /v1/client/sign_ins?_is_native=1&__clerk_api_version=...&_clerk_js_version=...
//        Origin: capy://app
//        strategy=oauth_google&redirect_url=capy://app/&oidc_prompt=select_account
//      -> external_verification_redirect_url (Google) + rotated client token
//         in the Authorization response header (kept in the pending login
//         file). This is Clerk's native-client flow, the same one the Capy
//         desktop app uses; cookie mode cannot complete the browser callback
//         because the browser has no __client cookie.
//      Clerk only redirects to allowlisted URLs and the Capy instance only
//      allowlists the desktop app's `capy://app/` scheme, so xrouter registers
//      itself as the `capy://` protocol handler (capyProtocolHandler.js).
//   2. The dashboard opens that URL in a dedicated browser window. After
//      Google sign-in Clerk redirects to
//      capy://app/?__clerk_status=...&rotating_token_nonce=... and the browser
//      hands that deep link to xrouter's handler, which relays it to
//      GET /api/oauth/capy/callback.
//   3. GET /v1/client/sign_ins/<id>?rotating_token_nonce=... (native flow,
//      Authorization: Bearer <clientJwt>)
//      -> created_session_id + rotated client token (Authorization header).
//      A transferable external account is completed with
//      POST /v1/client/sign_ups { transfer: "true" }.
//   4. The session is validated against api.capy.ai (/app/me,
//      /app/organizations, /app/orgs/<org>/devices, .../worktrees) and saved
//      as an OAuth connection:
//
//   accessToken            = Clerk clientJwt (minted into 60 s session JWTs by
//                            the executor on every request)
//   providerSpecificData   = { sessionId, userId, orgId, orgName, deviceId,
//                              worktreeRoot, authMethod: "browser-oauth" }
//
// Nothing here reads ~/.config/Capy: the device and its worktrees come from
// the Capy API.

import fs from "node:fs";
import path from "node:path";
import {
  createProviderConnection,
  getProviderConnectionById,
  updateProviderConnection,
} from "@/models";
import { getWritableDataDir } from "open-sse/utils/writableDataDir.js";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { CAPY_OAUTH_REDIRECT_URL, ensureCapyProtocolHandler } from "./capyProtocolHandler.js";
import { openCapyLoginWindow } from "./capyBrowserWindow.js";
import { readDeviceCredentials } from "open-sse/services/capyDevice/enroll.js";

const API = "https://api.capy.ai";
const FAPI = "https://clerk.capy.ai";
const ORIGIN = "https://capy.ai";
const DESKTOP_UA = "capy-desktop/0.13.2";
const CLERK_API_VERSION = "2026-08-20";
const CLERK_JS_VERSION = "6.43.1";
const CHROME_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PENDING_TTL_MS = 15 * 60 * 1000;

// ------------------------------------------------------------ pending login

function pendingFile() {
  return path.join(getWritableDataDir(), "capy-oauth-pending.json");
}

function readPending() {
  try {
    const data = JSON.parse(fs.readFileSync(pendingFile(), "utf8"));
    if (!data || typeof data !== "object") return null;
    if (Date.now() - Number(data.createdAt || 0) > PENDING_TTL_MS) return null;
    return data;
  } catch {
    return null;
  }
}

function writePending(pending) {
  const file = pendingFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(pending), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
}

// ------------------------------------------------------------- Clerk FAPI
//
// Clerk's native-client flow, the same one the Capy desktop app uses: every
// Frontend API request carries `_is_native=1` + the API/JS versions as query
// params, `Origin: capy://app`, and the client token as
// `Authorization: Bearer <clientJwt>`. The rotated client token comes back in
// the response `Authorization` header. Cookie mode (`__client` cookie +
// `Origin: https://capy.ai`) cannot complete the browser OAuth callback: the
// browser has no `__client` cookie, so Clerk answers the callback with
// `__clerk_status=failed` and no error code.

const CLERK_ORIGIN = "capy://app";
const CLERK_NATIVE_QUERY = `_is_native=1&__clerk_api_version=${CLERK_API_VERSION}&_clerk_js_version=${CLERK_JS_VERSION}`;

function clerkHeaders(extra = {}) {
  return {
    Origin: CLERK_ORIGIN,
    "User-Agent": CHROME_UA,
    ...extra,
  };
}

function clerkNativeUrl(pathname) {
  const sep = pathname.includes("?") ? "&" : "?";
  return `${FAPI}${pathname}${sep}${CLERK_NATIVE_QUERY}`;
}

function clientCookieFrom(res) {
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const raw of cookies) {
    const match = /(?:^|,\s*)__client=([^;]+)/.exec(raw);
    if (match) return match[1];
  }
  return null;
}

function bearerFrom(res) {
  // Clerk's native flow returns the rotated client token in the Authorization
  // response header as a bare JWT (no "Bearer " prefix); accept both forms.
  const raw = (res.headers.get("authorization") || "").trim();
  if (!raw) return null;
  return raw.replace(/^Bearer\s+/i, "") || null;
}

async function clerkFormPost(pathname, form, { clientJwt = null } = {}) {
  const headers = clerkHeaders({ "Content-Type": "application/x-www-form-urlencoded" });
  if (clientJwt) headers.Authorization = `Bearer ${clientJwt}`;
  const res = await fetch(clerkNativeUrl(pathname), {
    method: "POST",
    headers,
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON error page */
  }
  const rotatedJwt = bearerFrom(res);
  return {
    status: res.status,
    ok: res.ok,
    json,
    text,
    clientJwt: rotatedJwt || clientCookieFrom(res),
    rotatedJwt,
  };
}

async function clerkGet(pathname, { clientJwt }) {
  const headers = clerkHeaders({ Accept: "application/json" });
  if (clientJwt) headers.Authorization = `Bearer ${clientJwt}`;
  const res = await fetch(clerkNativeUrl(pathname), {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON error page */
  }
  const rotatedJwt = bearerFrom(res);
  return {
    status: res.status,
    ok: res.ok,
    json,
    text,
    clientJwt: rotatedJwt || clientCookieFrom(res),
    rotatedJwt,
  };
}

function clerkErrorDetail(res) {
  const err = res.json?.errors?.[0];
  return err?.long_message || err?.message || res.text.slice(0, 200);
}

function decodeJwtPayload(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return null;
    const json = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Cookie-mode FAPI GET (Cookie __client + Origin https://capy.ai, no
 * _is_native). Used for the remote-deployment flow where the user pastes the
 * `__client` cookie from their browser.
 */
async function clerkCookieGet(pathname, { clientJwt }) {
  const res = await fetch(`${FAPI}${pathname}`, {
    method: "GET",
    headers: {
      Cookie: `__client=${clientJwt}`,
      Accept: "application/json",
      Origin: ORIGIN,
      "__clerk_api_version": CLERK_API_VERSION,
      "_clerk_js_version": CLERK_JS_VERSION,
      "User-Agent": CHROME_UA,
    },
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON error page */
  }
  return { status: res.status, ok: res.ok, json, text };
}

async function mintSessionJwt({ clientJwt, clientJwts = [], sessionId }) {
  // Mint with the __client cookie + Origin https://capy.ai (no _is_native):
  // that yields a session JWT with azp=https://capy.ai, which api.capy.ai
  // accepts. (Native Bearer mint yields an azp-less JWT that api.capy.ai
  // rejects with 401.)
  const candidates = [...new Set([clientJwt, ...clientJwts].filter(Boolean))];
  let lastError = null;
  for (const candidate of candidates) {
    const res = await fetch(`${FAPI}/v1/client/sessions/${encodeURIComponent(sessionId)}/tokens`, {
      method: "POST",
      headers: {
        Cookie: `__client=${candidate}`,
        "Content-Type": "application/json",
        Origin: ORIGIN,
        "__clerk_api_version": CLERK_API_VERSION,
        "_clerk_js_version": CLERK_JS_VERSION,
        "User-Agent": CHROME_UA,
      },
      body: "{}",
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON */
    }
    if (res.ok && json?.jwt) {
      return { jwt: json.jwt, clientJwt: bearerFrom(res) || candidate };
    }
    lastError = new Error(`Clerk token mint ${res.status}: ${text.slice(0, 200)}`);
    if (res.status !== 401 && res.status !== 403) break;
  }
  throw lastError || new Error("Clerk token mint gagal");
}

// ------------------------------------------------------------- Capy API

async function capyApiGet(pathname, jwt, timeoutMs = 15000) {
  const res = await fetch(`${API}${pathname}`, {
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/json",
      Origin: ORIGIN,
      "User-Agent": DESKTOP_UA,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON error page */
  }
  return { ok: res.ok, status: res.status, json, text };
}

// ------------------------------------------------------------ browser login

/**
 * Start a Clerk OAuth sign-in for the dashboard's browser tab.
 * Returns the Google sign-in URL + the pending sign-in id the modal polls.
 */
export async function startCapyBrowserLogin({ origin, reconnectConnectionId = null } = {}) {
  const base = String(origin || "").replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) {
    const err = new Error("origin tidak valid untuk callback login Capy");
    err.code = "CAPY_BAD_ORIGIN";
    throw err;
  }
  // Clerk only redirects to allowlisted URLs; the Capy instance allowlists the
  // desktop app's `capy://app/` scheme. When the dashboard runs on this same
  // machine (localhost origin), xrouter registers itself as the `capy://`
  // handler so the browser delivers the callback to xrouter automatically.
  // On a remote/server deployment the user's browser is on another machine, so
  // the callback URL is pasted back into the dashboard instead (see
  // parseCapyCallbackUrl + POST /api/oauth/capy { action: "complete" }).
  let port = 20128;
  let local = false;
  try {
    const parsed = new URL(base);
    if (parsed.port) port = Number(parsed.port);
    else if (parsed.protocol === "https:") port = 443;
    else port = 80;
    local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname);
  } catch {
    /* keep default */
  }
  let handler = { registered: false };
  if (local) {
    let cliToken = null;
    try {
      cliToken = await getConsistentMachineId("9r-cli-auth");
    } catch {
      /* handler relay will fail without a token; login still returns the URL */
    }
    handler = ensureCapyProtocolHandler({ port, token: cliToken });
  }
  const redirectUrl = CAPY_OAUTH_REDIRECT_URL;
  const res = await clerkFormPost("/v1/client/sign_ins", {
    strategy: "oauth_google",
    redirect_url: redirectUrl,
    oidc_prompt: "select_account",
  });
  const response = res.json?.response;
  const url = response?.first_factor_verification?.external_verification_redirect_url;
  if (!res.ok || !response?.id || !url) {
    throw new Error(`Clerk sign_ins ${res.status}: ${clerkErrorDetail(res)}`);
  }
  if (!res.clientJwt) {
    throw new Error("Clerk sign_ins tidak mengembalikan client token");
  }
  const pending = {
    signInId: response.id,
    clientJwt: res.clientJwt,
    redirectUrl,
    reconnectConnectionId: reconnectConnectionId ? String(reconnectConnectionId) : null,
    createdAt: Date.now(),
    status: "pending",
    error: null,
    result: null,
  };
  writePending(pending);
  let loginWindow = { opened: false, reason: "remote-origin" };
  if (local) {
    try {
      loginWindow = openCapyLoginWindow(url);
    } catch {
      /* fall back to a normal browser tab */
    }
  }
  return {
    ok: true,
    signInId: pending.signInId,
    url,
    redirectUrl,
    handlerRegistered: handler?.registered === true,
    windowOpened: loginWindow?.opened === true,
  };
}

/**
 * Parse the Clerk callback URL the browser ends up on after Google sign-in:
 * `capy://app/?__clerk_status=...&rotating_token_nonce=...` (also accepts a
 * bare query string or any URL carrying those params). Used by the dashboard's
 * "paste callback URL" step for remote/server deployments where the browser
 * cannot reach xrouter's local `capy://` handler.
 */
export function parseCapyCallbackUrl(input) {
  const raw = String(input || "").trim();
  if (!raw) throw new Error("URL callback kosong");
  let query = "";
  if (raw.startsWith("?")) {
    query = raw.slice(1);
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    const qIndex = raw.indexOf("?");
    query = qIndex === -1 ? "" : raw.slice(qIndex + 1);
  } else {
    query = raw;
  }
  const hashIndex = query.indexOf("#");
  if (hashIndex !== -1) query = query.slice(0, hashIndex);
  const params = new URLSearchParams(query);
  const rotatingTokenNonce = params.get("rotating_token_nonce");
  const clerkStatus = params.get("__clerk_status");
  const clerkErrorCode = params.get("__clerk_error_code");
  if (!rotatingTokenNonce && !clerkStatus && !clerkErrorCode) {
    throw new Error("URL callback tidak berisi parameter Clerk (__clerk_status / rotating_token_nonce)");
  }
  return { rotatingTokenNonce, clerkStatus, clerkErrorCode };
}

/**
 * Finish the browser login from the Clerk callback (GET /api/oauth/capy/callback).
 * Exchanges the callback params for a Clerk session, discovers org/device/
 * worktree through the Capy API and saves the OAuth connection.
 */
export async function completeCapyBrowserLogin({ rotatingTokenNonce = null, clerkStatus = null, clerkErrorCode = null } = {}) {
  const pending = readPending();
  if (!pending || pending.status !== "pending") {
    const err = new Error("Tidak ada login Capy yang sedang menunggu. Mulai lagi dari dashboard.");
    err.code = "CAPY_NO_PENDING";
    throw err;
  }
  try {
    const result = await finishCapyBrowserLogin(pending, { rotatingTokenNonce, clerkStatus, clerkErrorCode });
    writePending({ ...pending, status: "completed", result, error: null });
    return result;
  } catch (err) {
    writePending({ ...pending, status: "failed", error: err?.message || String(err) });
    throw err;
  }
}

/**
 * Finish the login from a Clerk `__client` cookie value copied out of the
 * user's browser. This is the remote/server deployment path: the browser runs
 * on another machine and cannot reach xrouter's local `capy://` handler, so
 * the user logs in at https://capy.ai and pastes the `__client` cookie. The
 * cookie is the Clerk client token; GET /v1/client lists its sessions and the
 * active one is saved as the Capy connection.
 */
export async function completeCapyBrowserLoginWithClientToken(clientToken, { reconnectConnectionId = null } = {}) {
  const token = String(clientToken || "").trim().replace(/^__client=/, "");
  if (!token) throw new Error("Token __client kosong");
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload.id !== "string" || !payload.id.startsWith("client_")) {
    throw new Error(
      "Token bukan cookie __client Clerk. Salin nilai cookie __client (bukan __session) dari https://clerk.capy.ai."
    );
  }
  const res = await clerkCookieGet("/v1/client", { clientJwt: token });
  if (!res.ok) {
    throw new Error(`Clerk /v1/client ${res.status}: ${clerkErrorDetail(res)}`);
  }
  const client = res.json?.response || {};
  const sessions = Array.isArray(client.sessions) ? client.sessions : [];
  const session =
    sessions.find((s) => s?.id === client.last_active_session_id && s?.status === "active") ||
    sessions.find((s) => s?.status === "active") ||
    sessions[0] ||
    null;
  if (!session?.id) {
    throw new Error("Tidak ada sesi aktif di browser. Login dulu di https://capy.ai lalu salin cookie __client.");
  }
  const pending = readPending();
  const reconnectId = reconnectConnectionId || pending?.reconnectConnectionId || null;
  const result = await finalizeCapyConnection({
    clientJwt: token,
    candidateJwts: [token],
    sessionId: session.id,
    userId: session.user?.id || null,
    reconnectConnectionId: reconnectId,
  });
  if (pending && pending.status === "pending") {
    writePending({ ...pending, status: "completed", result, error: null });
  }
  return result;
}

/**
 * Clerk redirects with `__clerk_status=failed` and no error code when the
 * sign-in was blocked or the OAuth exchange failed; the actual reason is
 * stored on the sign-in attempt (`first_factor_verification.error`). Reload it
 * so the dashboard shows the real message instead of "unknown".
 */
async function signInFailureDetail(pending) {
  try {
    const reload = await clerkGet(`/v1/client/sign_ins/${encodeURIComponent(pending.signInId)}`, {
      clientJwt: pending.clientJwt,
    });
    const error = reload.json?.response?.first_factor_verification?.error;
    return error?.long_message || error?.message || error?.code || null;
  } catch {
    return null;
  }
}

async function finishCapyBrowserLogin(pending, { rotatingTokenNonce, clerkStatus, clerkErrorCode }) {
  const transferable = clerkErrorCode === "external_account_exists" || clerkErrorCode === "external_account_not_found";
  if (clerkStatus === "failed" && !transferable) {
    throw new Error(`Login Google gagal (${clerkErrorCode || (await signInFailureDetail(pending)) || "unknown"})`);
  }
  const query = rotatingTokenNonce ? `?rotating_token_nonce=${encodeURIComponent(rotatingTokenNonce)}` : "";
  const reload = await clerkGet(`/v1/client/sign_ins/${encodeURIComponent(pending.signInId)}${query}`, {
    clientJwt: pending.clientJwt,
  });
  if (!reload.ok) {
    throw new Error(`Clerk sign_ins reload ${reload.status}: ${clerkErrorDetail(reload)}`);
  }
  let clientJwt = reload.clientJwt || reload.rotatedJwt || pending.clientJwt;
  const candidateJwts = [reload.clientJwt, reload.rotatedJwt, pending.clientJwt].filter(Boolean);
  const response = reload.json?.response || {};
  let sessionId = response.created_session_id || null;
  let client = reload.json?.client ?? reload.json?.meta?.client ?? null;
  if (!sessionId && response.first_factor_verification?.status === "transferable") {
    const transfer = await clerkFormPost("/v1/client/sign_ups", { transfer: "true" }, { clientJwt });
    if (!transfer.ok) {
      throw new Error(`Clerk sign_ups transfer ${transfer.status}: ${clerkErrorDetail(transfer)}`);
    }
    clientJwt = transfer.clientJwt || transfer.rotatedJwt || clientJwt;
    candidateJwts.unshift(transfer.clientJwt, transfer.rotatedJwt);
    sessionId = transfer.json?.response?.created_session_id || null;
    client = transfer.json?.client ?? transfer.json?.meta?.client ?? client;
  }
  if (!sessionId) {
    throw new Error("Clerk tidak membuat sesi (created_session_id kosong)");
  }
  const session = client?.sessions?.find((s) => s?.id === sessionId) || client?.sessions?.[0] || null;
  const userId = session?.user?.id || null;
  return finalizeCapyConnection({
    clientJwt,
    candidateJwts: candidateJwts.filter(Boolean),
    sessionId,
    userId,
    reconnectConnectionId: pending.reconnectConnectionId,
  });
}

async function finalizeCapyConnection({ clientJwt, candidateJwts = [], sessionId, userId = null, reconnectConnectionId = null }) {
  const minted = await mintSessionJwt({ clientJwt, clientJwts: candidateJwts, sessionId });
  const jwt = minted.jwt;
  clientJwt = minted.clientJwt;
  const me = await capyApiGet("/app/me", jwt);
  if (!me.ok) throw new Error(`api.capy.ai /app/me menjawab ${me.status}`);
  const orgsRes = await capyApiGet("/app/organizations", jwt);
  const orgs = Array.isArray(orgsRes.json) ? orgsRes.json : [];
  const preferredOrgId = me.json?.preferences?.preferredOrgId || null;
  const org = orgs.find((o) => o?.id === preferredOrgId) || orgs[0] || null;

  let device = null;
  let worktreeRoot = "";
  let modelCount = 0;
  if (org?.id) {
    const devicesRes = await capyApiGet(`/app/orgs/${encodeURIComponent(org.id)}/devices`, jwt);
    const devices = Array.isArray(devicesRes.json) ? devicesRes.json : [];
    // Prefer xrouter's own headless device so the connection does not depend
    // on the Capy desktop app being installed or running.
    const localDeviceId = readDeviceCredentials()?.deviceId || null;
    device =
      devices.find((d) => d?.id === localDeviceId && d?.connected === true) ||
      devices.find((d) => d?.id === localDeviceId) ||
      devices.find((d) => d?.connected === true) ||
      devices[0] ||
      null;
    if (device?.id) {
      const wtRes = await capyApiGet(
        `/app/orgs/${encodeURIComponent(org.id)}/devices/${encodeURIComponent(device.id)}/worktrees`,
        jwt
      );
      const entries = Array.isArray(wtRes.json?.entries) ? wtRes.json.entries : [];
      const active = entries.find((e) => e?.state === "active" && e?.root) || entries.find((e) => e?.root) || null;
      worktreeRoot = active?.root || "";
    }
    const modelsRes = await capyApiGet(`/app/models?orgId=${encodeURIComponent(org.id)}`, jwt);
    modelCount = Array.isArray(modelsRes.json) ? modelsRes.json.length : 0;
  }

  const email = me.json?.email || null;
  const displayName = [me.json?.firstName, me.json?.lastName].filter(Boolean).join(" ") || email || "Capy";
  const providerSpecificData = {
    sessionId,
    userId: userId || me.json?.id || null,
    orgId: org?.id || null,
    orgName: org?.name || "",
    deviceId: device?.id || null,
    worktreeRoot,
    authMethod: "browser-oauth",
  };

  let connection;
  if (reconnectConnectionId) {
    const existing = await getProviderConnectionById(String(reconnectConnectionId));
    if (!existing || existing.provider !== "capy") {
      const err = new Error("Connection to reconnect not found for capy");
      err.code = "RECONNECT_NOT_FOUND";
      throw err;
    }
    connection = await updateProviderConnection(existing.id, {
      accessToken: clientJwt,
      email: email || existing.email || null,
      displayName: displayName || existing.displayName || null,
      providerSpecificData: { ...(existing.providerSpecificData || {}), ...providerSpecificData },
      testStatus: "active",
      lastError: null,
      lastErrorAt: null,
    });
  } else {
    connection = await createProviderConnection({
      provider: "capy",
      authType: "oauth",
      accessToken: clientJwt,
      refreshToken: null,
      expiresAt: null,
      email,
      displayName,
      providerSpecificData,
      testStatus: "active",
    });
  }

  return {
    success: true,
    connection: {
      id: connection.id,
      provider: connection.provider,
      email: connection.email,
      displayName: connection.displayName,
      name: connection.name,
    },
    status: {
      sessionId,
      orgId: providerSpecificData.orgId,
      orgName: providerSpecificData.orgName,
      deviceId: providerSpecificData.deviceId,
      worktreeRoot,
      modelCount,
    },
  };
}

/** Pending login status for the dashboard modal (GET /api/oauth/capy?signInId=...). */
export function getCapyBrowserLoginStatus(signInId = null) {
  const pending = readPending();
  if (!pending) return { ok: true, status: "idle" };
  if (signInId && pending.signInId !== signInId) return { ok: true, status: "idle" };
  return {
    ok: true,
    status: pending.status,
    signInId: pending.signInId,
    error: pending.error || null,
    result: pending.result || null,
  };
}
