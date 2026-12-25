// Capy executor (capy.ai, API 0.13.2, linux x86_64).
//
// Semua konstanta di bawah diukur live pada 2026-12-24 terhadap capy-desktop
// 0.13.2 (Electron 45.3.3). Ringkas protokol:
//
//   1. Login lewat tab browser (Clerk OAuth, lihat src/lib/oauth/services/capy.js)
//        -> clientJwt (Clerk client token) + sessionId disimpan di baris
//        koneksi OAuth (accessToken + providerSpecificData.sessionId).
//        Executor TIDAK membaca file sesi desktop.
//   2. POST clerk.capy.ai/v1/client/sessions/<sid>/tokens
//        Cookie: __client=<clientJwt>
//        Origin: https://capy.ai            (wajib; Authorization + Origin
//                                            bersamaan -> 400 "Setting both the
//                                            'Origin' and 'Authorization'
//                                            headers is forbidden")
//        __clerk_api_version: 2026-08-20
//        _clerk_js_version: 6.43.1
//        -> { jwt }  dengan azp="https://capy.ai", exp = iat + 60 s.
//        Tanpa azp (mint lewat Bearer) api.capy.ai menjawab 401
//        {"_tag":"capy/Unauthorized"}.
//   3. api.capy.ai/app/*  Authorization: Bearer <sessionJwt>
//        GET  /app/models?orgId=<org>          -> katalog (76 model dengan
//                                                  header fitur desktop,
//                                                  termasuk 3 model free-with-ads)
//        POST /app/orgs/<org>/jams             -> jam device. WAJIB:
//             model: { modelId, reasoningMode }     (string -> 400 kosong)
//             message: <prompt>                     (kosong -> 400 kosong)
//             device: { deviceId,
//                       workspace: { kind:"worktree",
//                                    base:{ root:<worktree> },
//                                    repos: [],
//                                    root:<worktree> } }
//             Dengan model di create, jam menjawab sendiri; /message lanjutan
//             hanya menambah turn di atas seed, jadi executor TIDAK memanggil
//             /message.
//        GET  /app/orgs/<org>/jams/<jam>/events/stream?after=<id>&limit=N
//             NDJSON: {"kind":"page"} -> {"kind":"event","item":{...}} ->
//             {"kind":"end"}. Item "assistant" membawa payload.blocks[]:
//               { type:"thinking", text }            -> reasoning_content
//               { type:"tool_use", toolName, args }  -> catatan aktivitas tool
//               { type:"tool_use", toolName:"message_user",
//                 args:{ state:"final", text } }     -> content (jawaban)
//               { type:"text", text }                -> content
//             kegagalan: kind "error", payload.code "insufficient_credits"
//             (jam cloud tanpa kredit) / pesan error lain.
//
// Batasan yang terukur dan ikut ditangani di sini:
//   - Jam harus menempel pada device yang ONLINE (tunnel device hidup).
//     Kalau tunnel putus: 400 "This device is offline".
//   - workspace.root harus salah satu worktree yang benar-benar dipegang
//     device. Executor mengambilnya dari API
//     (GET /app/orgs/<org>/devices/<deviceId>/worktrees), bukan dari file
//     desktop. Root lain -> 400 "This device holds no Capy worktree at <root>".
//   - Token umur 60 s; cache 25 s, re-mint paksa saat 401.
//   - Satu request = satu jam (stateless): seluruh transkrip diratakan jadi
//     satu prompt, sama seperti lane web-cookie lain (yiaho/deepseek-web).
//
// Tool calling: jam Capy adalah agent thread dengan tool internalnya sendiri
// (execute, web_search, message_user) dan API-nya tidak punya field tools[].
// Maka tools[] klien dijembatani lewat kontrak teks bersama webTools.js
// (<tool>{"name":...,"arguments":...,"_nonce":...}</tool>): kontrak ditulis ke
// prompt, balasan model di-parse kembali menjadi tool_calls OpenAI. Aktivitas
// tool internal jam ditampilkan sebagai catatan di reasoning_content, bukan
// sebagai tool_calls (klien tidak bisa menjalankan tool internal Capy).
//
// Streaming: jawaban diikuti lewat /events/stream (endpoint yang sama dengan
// aplikasi desktop) dan delta-nya dialirkan langsung: thinking -> reasoning_content,
// text/message_user final -> content, tool_use internal -> catatan reasoning.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { BaseExecutor } from "./base.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { estimateInputTokens, estimateOutputTokens } from "../utils/usageTracking.js";
import { CAPY_CATALOG_BY_ID } from "../providers/capyCatalog.js";
import { prepareToolMessages } from "../translator/webTools.js";
import { parseToolCallReply, resolveToolChoice, generateToolCallId } from "./deepseekWebToolBridge.js";
import { translateCapyToolUse, detectHarness } from "../services/capyToolTranslate.js";
import { readDeviceCredentials } from "../services/capyDevice/enroll.js";


const API = "https://api.capy.ai";
const FAPI = "https://clerk.capy.ai";
const ORIGIN = "https://capy.ai";
const DESKTOP_UA = "capy-desktop/0.13.2";
// The desktop app (0.13.2) sends these on every /app/* request. `ads-models`
// is what unlocks the free-with-ads catalogue (DeepSeek V4.1 Flash / GLM-5.3-
// Flash `-ads` ids); the rest keep the request indistinguishable from the
// app's own.
export const CAPY_CLIENT_FEATURES = ["message-edit", "visual", "ads-models", "needs-you", "tolerant-models"];

let cachedClientId = null;

/**
 * Stable per-install id for `x-capy-client-id` (the desktop app keeps a random
 * 32-hex id in localStorage and sends it on every request). Persisted under
 * ~/.capy/xrouter-client-id so it survives restarts.
 */
export function capyClientId() {
  if (cachedClientId) return cachedClientId;
  const fromEnv = String(process.env.CAPY_CLIENT_ID || "").trim();
  if (fromEnv) {
    cachedClientId = fromEnv;
    return cachedClientId;
  }
  const file = path.join(capyDataHome(), "xrouter-client-id");
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (/^[a-f0-9]{32}$/i.test(existing)) {
      cachedClientId = existing;
      return cachedClientId;
    }
  } catch {
    /* create below */
  }
  const id = crypto.randomBytes(16).toString("hex");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, id, { mode: 0o600 });
  } catch {
    /* in-memory only */
  }
  cachedClientId = id;
  return cachedClientId;
}

export function capyClientHeaders() {
  let timeZone = "";
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    /* no ICU data */
  }
  return {
    "x-capy-client-features": CAPY_CLIENT_FEATURES.join(","),
    "x-capy-client-surface": "desktop",
    "x-capy-client-id": capyClientId(),
    ...(timeZone ? { "x-capy-client-timezone": timeZone } : {}),
  };
}
const CHROME_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CLERK_API_VERSION = "2026-08-20";
const CLERK_JS_VERSION = "6.43.1";
const FREE_MODEL = "particle/particle-1";
const TOKEN_TTL_MS = 25_000;
const STREAM_POLL_MS = Number(process.env.CAPY_STREAM_POLL_MS || 250);
const ANSWER_TIMEOUT_MS = Number(process.env.CAPY_ANSWER_TIMEOUT_MS || 120_000);
const MAX_PROMPT_CHARS = Number(process.env.CAPY_PROMPT_MAX_CHARS || 24_000);

const REASONING_MODES = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

// --------------------------------------------------------------------- paths

function capyDataHome() {
  return process.env.CAPY_DATA_HOME || path.join(os.homedir(), ".capy");
}

// ------------------------------------------------------------- crypto (safeStorage)

/**
 * Decrypt an Electron safeStorage blob produced on Linux with the basic_text
 * backend: base64 of "v10" || AES-128-CBC(plaintext) with the static key
 * PBKDF2-HMAC-SHA1("peanuts", "saltysalt", 1, 16) and a 16-space IV.
 * Kept for tests/diagnostics; the executor itself never reads desktop files.
 */
export function decryptCapyBlob(b64) {
  const raw = Buffer.from(String(b64 || ""), "base64");
  if (raw.length < 3) return raw.toString("utf8");
  const tag = raw.subarray(0, 3).toString("latin1");
  if (tag !== "v10") return raw.toString("utf8");
  const key = crypto.pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(raw.subarray(3)), decipher.final()]).toString("utf8");
}

// ------------------------------------------------------------------- token

// sessionId -> { jwt, at }. A connection row carries its own Clerk session
// (accessToken = clientJwt, providerSpecificData.sessionId), so several Capy
// accounts can coexist.
const tokenCache = new Map();

export function resetCapyTokenCache() {
  tokenCache.clear();
}

/**
 * Resolve the Clerk session for a request. OAuth connections carry
 * accessToken (clientJwt) + providerSpecificData.sessionId; there is no
 * desktop-file fallback — login happens in a browser tab.
 */
export function resolveCapySession(credentials = null) {
  const pdata = credentials?.providerSpecificData || {};
  if (credentials?.accessToken && pdata.sessionId) {
    return {
      sessionId: pdata.sessionId,
      clientJwt: credentials.accessToken,
      userId: pdata.userId || null,
      backend: "oauth",
    };
  }
  return null;
}

export async function mintCapySessionJwt({ force = false, signal = null, proxyOptions = null, log = null, session = null } = {}) {
  const sess = session;
  if (!sess?.sessionId || !sess?.clientJwt) throw new Error("capy: sesi Clerk tidak tersedia");
  const cached = tokenCache.get(sess.sessionId);
  if (!force && cached && Date.now() - cached.at < TOKEN_TTL_MS) {
    return cached.jwt;
  }

  const res = await proxyAwareFetch(
    `${FAPI}/v1/client/sessions/${encodeURIComponent(sess.sessionId)}/tokens`,
    {
      method: "POST",
      headers: {
        // Clerk's native-client flow: the client token travels as the __client
        // cookie so the minted JWT carries azp=https://capy.ai. Sending
        // Authorization instead produces an azp-less JWT that api.capy.ai
        // rejects with 401.
        Cookie: `__client=${sess.clientJwt}`,
        "Content-Type": "application/json",
        Origin: ORIGIN,
        "__clerk_api_version": CLERK_API_VERSION,
        "_clerk_js_version": CLERK_JS_VERSION,
        "User-Agent": CHROME_UA,
      },
      body: "{}",
      signal,
    },
    proxyOptions
  );

  const text = await res.text();
  if (!res.ok) {
    log?.warn?.("CAPY", `mint failed ${res.status}: ${text.slice(0, 200)}`);
    throw new Error(`capy mint ${res.status}: ${text.slice(0, 200)}`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`capy mint: non-JSON answer ${text.slice(0, 120)}`);
  }
  if (!json?.jwt) throw new Error("capy mint: no jwt in answer");

  tokenCache.set(sess.sessionId, { jwt: json.jwt, at: Date.now() });
  return json.jwt;
}

async function capyRequest(pathname, { method = "GET", body = null, signal, proxyOptions, log, session = null, headers = {} } = {}) {
  const call = async (jwt) =>
    proxyAwareFetch(
      `${API}${pathname}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: "application/json",
          Origin: ORIGIN,
          "User-Agent": DESKTOP_UA,
          ...capyClientHeaders(),
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal,
      },
      proxyOptions
    );

  let jwt = await mintCapySessionJwt({ signal, proxyOptions, log, session });
  let res = await call(jwt);
  if (res.status === 401) {
    // 60-second tokens: one forced re-mint is the whole recovery.
    jwt = await mintCapySessionJwt({ force: true, signal, proxyOptions, log, session });
    res = await call(jwt);
  }
  return res;
}

async function capyFetch(pathname, opts = {}) {
  const res = await capyRequest(pathname, opts);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* NDJSON or plain text */
  }
  return { status: res.status, ok: res.ok, json, text };
}

// ------------------------------------------------------- API discovery (no desktop files)

const DISCOVERY_TTL_MS = Number(process.env.CAPY_DISCOVERY_TTL_MS || 60_000);
const discoveryCache = new Map();

export function resetCapyDiscoveryCache() {
  discoveryCache.clear();
}

/**
 * Local fallback for the worktree root when the device's /worktrees endpoint
 * refuses (measured: 502 DeviceWorkspaceRefused on a freshly enrolled headless
 * device). The headless device lives on this machine, so its worktree base is
 * readable directly.
 */
function localCapyWorktreeRoot() {
  const base = process.env.CAPY_WORKTREE_BASE || path.join(os.homedir(), ".capy", "worktrees");
  try {
    const names = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("jam_"))
      .map((entry) => entry.name)
      .sort();
    if (names.length > 0) return path.join(base, names[names.length - 1]);
  } catch {
    // No local worktree base: leave the root unresolved.
  }
  return null;
}

/**
 * Resolve the org, online device and a worktree root through the Capy API
 * instead of reading ~/.config/Capy or ~/.capy/device/workspaces.json.
 */
export async function discoverCapyTarget({ session, signal, proxyOptions, log, force = false, preferredDeviceId = null }) {
  const cacheKey = `${session.sessionId}:${preferredDeviceId || ""}`;
  const cached = discoveryCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached;

  const me = await capyFetch("/app/me", { signal, proxyOptions, log, session });
  const orgs = await capyFetch("/app/organizations", { signal, proxyOptions, log, session });
  const orgList = Array.isArray(orgs.json) ? orgs.json : [];
  const preferred = me.json?.preferences?.preferredOrgId || null;
  const org = orgList.find((o) => o?.id === preferred) || orgList[0] || null;

  let device = null;
  let worktreeRoot = null;
  if (org?.id) {
    const devices = await capyFetch(`/app/orgs/${encodeURIComponent(org.id)}/devices`, { signal, proxyOptions, log, session });
    const list = Array.isArray(devices.json) ? devices.json : [];
    // xrouter's own headless device always wins over the connection's stored
    // deviceId: the Capy desktop app must never execute the jam's tool calls.
    const ownDeviceId = readDeviceCredentials()?.deviceId || null;
    device =
      list.find((d) => d?.id === ownDeviceId) ||
      list.find((d) => d?.id === preferredDeviceId && d?.connected === true) ||
      list.find((d) => d?.connected === true) ||
      list.find((d) => d?.id === preferredDeviceId) ||
      list[0] ||
      null;
    if (device?.id) {
      const wt = await capyFetch(
        `/app/orgs/${encodeURIComponent(org.id)}/devices/${encodeURIComponent(device.id)}/worktrees`,
        { signal, proxyOptions, log, session }
      );
      const entries = Array.isArray(wt.json?.entries) ? wt.json.entries : [];
      const active = entries.find((e) => e?.state === "active" && e?.root) || entries.find((e) => e?.root) || null;
      worktreeRoot = active?.root || null;
      if (!worktreeRoot) worktreeRoot = localCapyWorktreeRoot();
    }
  }

  const found = {
    at: Date.now(),
    orgId: org?.id || null,
    orgName: org?.name || null,
    deviceId: device?.id || null,
    worktreeRoot,
  };
  if (found.orgId && found.deviceId && found.worktreeRoot) discoveryCache.set(cacheKey, found);
  return found;
}

// --------------------------------------------------------------- jam helpers

function crockfordUlid() {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let ts = Date.now();
  let out = "";
  for (let i = 0; i < 10; i += 1) {
    out = alphabet[ts % 32] + out;
    ts = Math.floor(ts / 32);
  }
  for (let i = 0; i < 16; i += 1) out += alphabet[crypto.randomInt(32)];
  return out;
}

export function newJamId() {
  return `jam_${crockfordUlid()}`;
}

export function resolveCapyModel(model) {
  // The thinking-level suffix ("particle/particle-1(low)") is a gateway
  // convention, not part of the upstream id.
  const raw = String(model || "").trim().replace(/\([^()]+\)\s*$/, "").trim();
  if (!raw) return FREE_MODEL;
  // Clients pass "capy/particle/particle-1" -> upstream wants the part after the
  // provider prefix; a bare id is forwarded as-is (passthroughModels).
  return raw;
}

export function resolveCapyToolMode(tools = []) {
  const env = String(process.env.CAPY_TOOL_MODE || "").trim().toLowerCase();
  if (env === "prompt" || env === "bridge") return "prompt";
  if (env === "native") return "native";
  if (!Array.isArray(tools) || tools.length === 0) return "native";
  return detectHarness(tools) === "generic" ? "prompt" : "native";
}

export function resolveReasoningMode(body, modelId = null) {
  const meta = modelId ? CAPY_CATALOG_BY_ID[modelId] : null;
  const efforts = Array.isArray(meta?.efforts) ? meta.efforts : [];
  const fallback = meta?.defaultEffort || (efforts.includes("high") ? "high" : efforts[efforts.length - 1]) || "high";
  const effort = body?.reasoning_effort ?? body?.reasoning?.effort ?? body?.reasoningMode;
  if (typeof effort === "string") {
    const level = effort.toLowerCase();
    if (REASONING_MODES.has(level) && (efforts.length === 0 || efforts.includes(level))) {
      return level;
    }
  }
  return fallback;
}

// ---------------------------------------------------------- prompt assembly

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part?.type === "text" || typeof part?.text === "string") return String(part.text || "");
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function messagesToPrompt(messages) {
  const lines = [];
  for (const message of messages || []) {
    const role = message?.role || "user";
    const text = contentText(message?.content);
    const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    if (role === "assistant" && toolCalls.length > 0) {
      // Keep the assistant's own tool call in the transcript so the tool
      // result that follows has its call to answer.
      const calls = toolCalls
        .map((call) => {
          const fn = call?.function || call || {};
          const name = typeof fn.name === "string" ? fn.name : "tool";
          const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
          return `[tool_call] ${name}(${args})`;
        })
        .join("\n");
      lines.push(`Assistant: ${[text, calls].filter(Boolean).join("\n")}`);
      continue;
    }
    if (!text) continue;
    if (role === "system") lines.push(text);
    else if (role === "assistant") lines.push(`Assistant: ${text}`);
    else if (role === "tool") lines.push(`Tool result (${message?.name || "tool"}): ${text}`);
    else lines.push(`User: ${text}`);
  }
  return lines.join("\n\n");
}

function fitPrompt(prompt) {
  if (prompt.length <= MAX_PROMPT_CHARS) return { prompt, trimmed: false };
  const head = prompt.slice(0, Math.floor(MAX_PROMPT_CHARS * 0.6));
  const tail = prompt.slice(-Math.floor(MAX_PROMPT_CHARS * 0.35));
  return { prompt: `${head}\n\n[...${prompt.length - head.length - tail.length} chars dropped...]\n\n${tail}`, trimmed: true };
}

/**
 * The jam agent has no client tools, so a request carrying tools[] gets the
 * shared plain-text tool contract (webTools.js) appended to the prompt. The
 * reply's <tool> block is parsed back into OpenAI tool_calls afterwards.
 */
function prepareCapyToolMessages(bodyObj, messages) {
  const rawTools = Array.isArray(bodyObj?.tools) && bodyObj.tools.length
    ? bodyObj.tools
    : Array.isArray(bodyObj?.functions) && bodyObj.functions.length
      ? bodyObj.functions.map((fn) => ({ type: "function", function: fn }))
      : [];
  if (rawTools.length === 0) return { hasTools: false, requestedTools: [], effectiveMessages: messages };
  const toolChoice = resolveToolChoice(bodyObj);
  if (toolChoice === "none") return { hasTools: false, requestedTools: rawTools, effectiveMessages: messages };
  const prepared = prepareToolMessages({ ...bodyObj, tools: rawTools }, messages);
  let effectiveMessages = prepared.effectiveMessages;
  if (toolChoice === "required" || (toolChoice && typeof toolChoice === "object" && toolChoice.name)) {
    const extra = toolChoice === "required"
      ? "IMPORTANT: you MUST call at least one of the client tools in your next reply. Reply with the <tool> block only, with no other text."
      : `IMPORTANT: you MUST call the client tool "${toolChoice.name}" in your next reply. Reply with the <tool> block only, with no other text.`;
    effectiveMessages = effectiveMessages.map((message, index) =>
      index === effectiveMessages.length - 1 && message.role === "system"
        ? { ...message, content: `${message.content}\n\n${extra}` }
        : message
    );
  }
  return { hasTools: true, requestedTools: rawTools, effectiveMessages };
}

// -------------------------------------------------------------- jam lifecycle

/**
 * Create a device jam. The upstream insists on a device workspace it already
 * knows: kind "worktree" rooted at one of the device's real Capy worktrees.
 *
 * Measured on 0.13.2:
 *   - `model` as a STRING is rejected (bare 400); it must be
 *     { modelId, reasoningMode } (or omitted).
 *   - `model` at create time is what makes the jam answer on its own; a
 *     follow-up /message without create-time model is a second turn on top of
 *     the seed text, so the executor seeds the real prompt here and skips
 *     /message entirely.
 */
export async function createCapyJam({
  orgId,
  deviceId,
  worktreeRoot,
  message = "",
  modelId = FREE_MODEL,
  reasoningMode = "high",
  signal,
  proxyOptions,
  log,
  session = null,
}) {
  const jamId = newJamId();
  const seed = String(message || "").trim() || "capy-provider";
  const body = {
    jamId,
    requestId: crypto.randomUUID(),
    message: seed,
    model: { modelId, reasoningMode },
    device: {
      deviceId,
      workspace: worktreeRoot
        ? { kind: "worktree", base: { root: worktreeRoot }, repos: [], root: worktreeRoot }
        : { kind: "worktree" },
    },
  };

  const res = await capyFetch(`/app/orgs/${orgId}/jams`, {
    method: "POST",
    body,
    signal,
    proxyOptions,
    log,
    session,
  });
  if (!res.ok) {
    const detail = res.json?.message || res.json?._tag || res.text.slice(0, 200);
    throw new Error(`capy createJam ${res.status}: ${detail}`);
  }
  return { jamId: res.json?.id || jamId, raw: res.json };
}

export async function sendCapyMessage({ orgId, jamId, text, modelId, reasoningMode, signal, proxyOptions, log, session = null }) {
  const res = await capyFetch(`/app/orgs/${orgId}/jams/${jamId}/message`, {
    method: "POST",
    body: {
      text,
      model: { modelId, reasoningMode },
      delivery: "queue",
      clientKey: crypto.randomUUID(),
      clientFeatures: ["message-edit", "visual", "ads-models", "needs-you", "tolerant-models"],
    },
    signal,
    proxyOptions,
    log,
    session,
  });
  if (!res.ok) {
    const detail = res.json?.message || res.json?._tag || res.text.slice(0, 200);
    throw new Error(`capy message ${res.status}: ${detail}`);
  }
  return res.json;
}

/**
 * Pull the final assistant text out of an events page.
 *
 * The jam answers the seed message on its own (create-time `model`), so there
 * is exactly one message event to match: `afterEventId` is not needed and the
 * answer is simply the last assistant `message_user`/final text block.
 */
export function extractCapyAnswer(items) {
  let answer = null;
  for (const item of items || []) {
    if (item?.kind === "error") {
      const payload = item.payload || {};
      const err = new Error(`capy: ${payload.code || "error"}: ${payload.message || "upstream error"}`);
      err.capyCode = payload.code || null;
      err.retryable = payload.retryable === true;
      throw err;
    }
    if (item?.kind !== "assistant") continue;
    const blocks = item?.payload?.blocks || [];
    for (const block of blocks) {
      if (block?.type === "tool_use" && block.toolName === "message_user" && block.args?.state === "final") {
        if (typeof block.args?.text === "string" && block.args.text) answer = block.args.text;
      }
    }
    if (!answer) {
      const texts = blocks.filter((b) => b?.type === "text" && typeof b?.text === "string").map((b) => b.text);
      if (texts.length) answer = texts.join("\n");
    }
  }
  return answer;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

async function readNdjsonStream(res, onLine, signal) {
  if (!res.body) {
    const text = await res.text();
    for (const line of text.split(/\r?\n/)) if (line.trim()) onLine(line);
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      if (signal?.aborted) throw Object.assign(new Error("Request aborted"), { name: "AbortError" });
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) onLine(line);
      }
    }
    const tail = `${buffer}${decoder.decode()}`.trim();
    if (tail) onLine(tail);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
}

function summarizeToolArgs(args) {
  if (!args || typeof args !== "object") return "";
  for (const key of ["query", "description", "command", "url", "path", "file_path", "code", "text"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) {
      const flat = value.replace(/\s+/g, " ").trim();
      return flat.length > 100 ? `${flat.slice(0, 100)}…` : flat;
    }
  }
  try {
    const flat = JSON.stringify(args);
    return flat.length > 100 ? `${flat.slice(0, 100)}…` : flat;
  } catch {
    return "";
  }
}

function finalTextDelta(state, text) {
  const current = state.content;
  if (!current) return text;
  if (current.trim() === text.trim()) return null;
  if (text.startsWith(current)) return text.slice(current.length);
  if (current.includes(text)) return null;
  return `\n\n${text}`;
}

/**
 * Translate one jam event into OpenAI-style deltas.
 *
 *   thinking block      -> reasoning_content (the model's live reasoning)
 *   internal tool_use   -> a short "→ tool(args)" note in reasoning_content
 *   message_user final  -> content (the answer)
 *   text block          -> content
 *   error event         -> state.error (thrown by the follow loop)
 */
export function applyCapyEvent(item, state, { requestedTools = null, nativeTools = null, workspaceRoot = null } = {}) {
  const deltas = [];
  if (!item || typeof item !== "object") return deltas;
  // A <tool> block is the client's tool call: the jam agent does not know
  // about client tools, so when the model emits one (as a final reply, a
  // progress message_user, or a text block) that IS the answer — stop
  // following and let the executor parse it into tool_calls.
  const isToolCallText = (text) => {
    if (!text || !Array.isArray(requestedTools) || requestedTools.length === 0) return false;
    if (!/<tool[\s>]/.test(text) && !/<tool_call[\s>]/.test(text)) return false;
    try {
      return parseToolCallReply(text, requestedTools).calls.length > 0;
    } catch {
      return false;
    }
  };
  if (item.kind === "error") {
    const payload = item.payload || {};
    const err = new Error(`capy: ${payload.code || "error"}: ${payload.message || "upstream error"}`);
    err.capyCode = payload.code || null;
    err.retryable = payload.retryable === true;
    state.error = err;
    return deltas;
  }
  if (item.kind !== "assistant") return deltas;
  const blocks = item?.payload?.blocks || [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "thinking") {
      const text = typeof block.text === "string" ? block.text : "";
      if (!text) continue;
      state.reasoning += text;
      deltas.push({ reasoning_content: text });
      continue;
    }
    if (block.type === "tool_use") {
      const toolName = typeof block.toolName === "string" ? block.toolName : "";
      const args = block.args && typeof block.args === "object" ? block.args : {};
      if (toolName === "message_user") {
        const text = typeof args.text === "string" ? args.text : "";
        if (isToolCallText(text)) {
          state.finalSeen = true;
          state.answer = text;
          const delta = finalTextDelta(state, text);
          if (delta) {
            state.content += delta;
            deltas.push({ content: delta });
          }
          continue;
        }
        if (args.state === "final") {
          state.finalSeen = true;
          if (text) {
            state.answer = text;
            const delta = finalTextDelta(state, text);
            if (delta) {
              state.content += delta;
              deltas.push({ content: delta });
            }
          }
        } else if (text) {
          const note = `\n→ message_user: ${text.replace(/\s+/g, " ").trim().slice(0, 160)}\n`;
          state.reasoning += note;
          deltas.push({ reasoning_content: note });
        }
        continue;
      }
      if (toolName) {
        const summary = summarizeToolArgs(args);
        if (Array.isArray(nativeTools) && nativeTools.length > 0) {
          let translated = null;
          try {
            translated = translateCapyToolUse({ toolUse: block, tools: nativeTools, workspaceRoot });
          } catch {
            translated = null;
          }
          if (translated?.toolCall) {
            const fn = translated.toolCall.function || {};
            let parsedArgs = {};
            if (typeof fn.arguments === "string") {
              try {
                parsedArgs = JSON.parse(fn.arguments);
              } catch {
                parsedArgs = {};
              }
            } else if (fn.arguments && typeof fn.arguments === "object") {
              parsedArgs = fn.arguments;
            }
            const call = {
              id: translated.toolCall.id || block.toolCallId || generateToolCallId(),
              name: fn.name,
              arguments: parsedArgs,
            };
            state.toolCalls = Array.isArray(state.toolCalls) ? state.toolCalls : [];
            state.toolCalls.push(call);
            state.finalSeen = true;
            const note = `\n→ ${toolName}${summary ? `(${summary})` : ""} → ${call.name}\n`;
            state.reasoning += note;
            deltas.push({ reasoning_content: note });
            deltas.push({ tool_call: call });
            continue;
          }
          if (Array.isArray(translated?.toolCalls) && translated.toolCalls.length > 0) {
            const calls = [];
            for (const tc of translated.toolCalls) {
              const fn = tc?.function || {};
              let parsedArgs = {};
              if (typeof fn.arguments === "string") {
                try {
                  parsedArgs = JSON.parse(fn.arguments);
                } catch {
                  parsedArgs = {};
                }
              } else if (fn.arguments && typeof fn.arguments === "object") {
                parsedArgs = fn.arguments;
              }
              calls.push({
                id: tc?.id || generateToolCallId(),
                name: fn.name,
                arguments: parsedArgs,
              });
            }
            state.toolCalls = Array.isArray(state.toolCalls) ? state.toolCalls : [];
            state.finalSeen = true;
            const note = `\n→ ${toolName}${summary ? `(${summary})` : ""} → ${calls.map((call) => call.name).join(", ")}\n`;
            state.reasoning += note;
            deltas.push({ reasoning_content: note });
            for (const call of calls) {
              state.toolCalls.push(call);
              deltas.push({ tool_call: call });
            }
            continue;
          }
          if (translated?.errorResult) {
            const note = `\n→ ${toolName}${summary ? `(${summary})` : ""} (tidak tersedia di harness)\n`;
            state.reasoning += note;
            deltas.push({ reasoning_content: note });
            continue;
          }
        }
        const note = `\n→ ${toolName}${summary ? `(${summary})` : ""}\n`;
        state.reasoning += note;
        deltas.push({ reasoning_content: note });
      }
      continue;
    }
    if (block.type === "text") {
      const text = typeof block.text === "string" ? block.text : "";
      if (!text) continue;
      if (isToolCallText(text)) {
        state.finalSeen = true;
        if (!state.answer) state.answer = text;
      }
      state.content += text;
      deltas.push({ content: text });
    }
  }
  return deltas;
}

/**
 * Follow a jam through the desktop app's own NDJSON stream endpoint
 * (`/events/stream?after=<newestEventId>`), replaying events oldest-first and
 * emitting deltas as they arrive. Stops at the final `message_user` answer, an
 * upstream error event, or when a text-only answer's jam goes idle.
 */
export async function followCapyJam({
  orgId,
  jamId,
  signal,
  proxyOptions,
  log,
  timeoutMs = ANSWER_TIMEOUT_MS,
  session = null,
  onDelta = null,
  requestedTools = null,
  nativeTools = null,
  workspaceRoot = null,
  pollDelayMs = STREAM_POLL_MS,
}) {
  const state = { reasoning: "", content: "", answer: null, finalSeen: false, error: null, toolCalls: [] };
  const seen = new Set();
  let cursor = null;
  let idleRounds = 0;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw Object.assign(new Error("Request aborted"), { name: "AbortError" });
    const query = `limit=50${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`;
    let res;
    try {
      res = await capyRequest(`/app/orgs/${orgId}/jams/${jamId}/events/stream?${query}`, {
        signal,
        proxyOptions,
        log,
        session,
        headers: { Accept: "application/x-ndjson" },
      });
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      log?.warn?.("CAPY", `stream error: ${err?.message || err}`);
      await sleep(pollDelayMs, signal);
      continue;
    }
    if (!res.ok) {
      await res.text().catch(() => {});
      if (res.status === 404) throw new Error("capy: jam hilang (404)");
      await sleep(pollDelayMs, signal);
      continue;
    }
    const items = [];
    await readNdjsonStream(
      res,
      (line) => {
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          return;
        }
        if (frame?.kind === "event" && frame.item?.id) items.push(frame.item);
      },
      signal
    );
    // The stream lists newest first; replay oldest first so deltas land in the
    // order the model produced them.
    items.reverse();
    let fresh = 0;
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      cursor = item.id;
      fresh += 1;
      const deltas = applyCapyEvent(item, state, { requestedTools, nativeTools, workspaceRoot });
      if (state.error) throw state.error;
      for (const delta of deltas) onDelta?.(delta);
    }
    if (state.finalSeen) break;
    if (fresh === 0) {
      idleRounds += 1;
      // A text-only answer (no message_user final) ends when the jam goes idle.
      if (state.content && idleRounds >= 3) {
        const detail = await capyFetch(`/app/orgs/${orgId}/jams/${jamId}`, { signal, proxyOptions, log, session });
        const status = detail.json?.status;
        if (detail.ok && status && status !== "working") break;
      }
    } else {
      idleRounds = 0;
    }
    await sleep(pollDelayMs, signal);
  }

  if (!state.finalSeen && !state.content) throw new Error("capy: timeout menunggu jawaban");
  return state;
}

export async function waitCapyAnswer({ orgId, jamId, signal, proxyOptions, log, timeoutMs = ANSWER_TIMEOUT_MS, session = null }) {
  const state = await followCapyJam({ orgId, jamId, signal, proxyOptions, log, timeoutMs, session });
  return state.answer || state.content;
}

/** One full round-trip: device jam seeded with the prompt -> stream -> final text. */
export async function capyChat({
  orgId,
  deviceId,
  worktreeRoot,
  prompt,
  modelId = FREE_MODEL,
  reasoningMode = "high",
  signal,
  proxyOptions,
  log,
  timeoutMs = ANSWER_TIMEOUT_MS,
  session = null,
}) {
  const { jamId } = await createCapyJam({
    orgId,
    deviceId,
    worktreeRoot,
    message: prompt,
    modelId,
    reasoningMode,
    signal,
    proxyOptions,
    log,
    session,
  });
  try {
    const state = await followCapyJam({ orgId, jamId, signal, proxyOptions, log, timeoutMs, session });
    return { text: state.answer || state.content, jamId, reasoning: state.reasoning };
  } catch (err) {
    // The jam exists even when the wait fails (timeout, upstream error,
    // abort); the executor uses this to clean it up.
    if (err && typeof err === "object") err.jamId = jamId;
    throw err;
  }
}

// ------------------------------------------------------------ thread cleanup
//
// Every xrouter request creates a device jam (thread) in the user's Capy
// workspace. Left alone they pile up in the sidebar. Cleanup runs after the
// answer is delivered, fire-and-forget, against the same /app API the desktop
// app uses:
//
//   settle (default) — POST /app/orgs/<org>/jams/<jamId>/settle (204). This is
//     the app's own "Settle" action (shortcut s): it moves the thread to the
//     Settled tab. Not destructive, not in the audit event list, and the jam
//     (with its events) stays intact — lowest detection risk.
//   delete — POST /app/orgs/<org>/jams/delete { jamIds: [jamId] }. Audited as
//     `thread.delete` and the app warns it "permanently removes <thread> and
//     its workspace": xrouter's jams attach to an existing worktree root, so
//     this can take the worktree with it. Opt-in only.
//   off — no cleanup.
//
// Mode comes from CAPY_THREAD_CLEANUP (settle|delete|off, default settle).
// A small random delay keeps the settle from landing on the exact commit
// timestamp of the answer; cleanup only ever touches the jam this request
// created, never any other thread.

export function capyThreadCleanupMode() {
  const raw = String(process.env.CAPY_THREAD_CLEANUP ?? "settle").trim().toLowerCase();
  if (["off", "none", "false", "0", "no"].includes(raw)) return "off";
  if (["delete", "remove", "purge"].includes(raw)) return "delete";
  return "settle";
}

export async function settleCapyJam({ orgId, jamId, signal, proxyOptions, log, session = null }) {
  const res = await capyFetch(`/app/orgs/${orgId}/jams/${jamId}/settle`, {
    method: "POST",
    signal,
    proxyOptions,
    log,
    session,
  });
  if (!res.ok) {
    const detail = res.json?.message || res.json?._tag || res.text.slice(0, 200);
    throw new Error(`capy settle ${res.status}: ${detail}`);
  }
  return true;
}

export async function deleteCapyJam({ orgId, jamId, signal, proxyOptions, log, session = null }) {
  const res = await capyFetch(`/app/orgs/${orgId}/jams/delete`, {
    method: "POST",
    body: { jamIds: [jamId] },
    signal,
    proxyOptions,
    log,
    session,
  });
  if (!res.ok) {
    const detail = res.json?.message || res.json?._tag || res.text.slice(0, 200);
    throw new Error(`capy delete ${res.status}: ${detail}`);
  }
  return true;
}

/**
 * Settling a jam while its turn is still running is cleared when the turn
 * ends (measured: POST /settle answers 204, then settledAt goes back to null
 * once the agent finishes). So cleanup waits for the jam to leave "working"
 * before settling/deleting it.
 */
async function waitCapyJamIdle({ orgId, jamId, signal, proxyOptions, log, session, timeoutMs = null }) {
  const pollMs = Number(process.env.CAPY_CLEANUP_POLL_MS || 1500);
  const deadline = Date.now() + (Number.isFinite(timeoutMs) ? timeoutMs : Number(process.env.CAPY_CLEANUP_IDLE_TIMEOUT_MS || 60_000));
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    const res = await capyFetch(`/app/orgs/${orgId}/jams/${jamId}`, { signal, proxyOptions, log, session });
    if (res.ok) {
      const status = res.json?.status;
      if (!status || status !== "working") return true;
    } else if (res.status === 404) {
      return false;
    }
    await sleep(pollMs, signal);
  }
  return false;
}

export async function cleanupCapyJam({ orgId, jamId, mode = capyThreadCleanupMode(), signal, proxyOptions, log, session = null }) {
  if (!orgId || !jamId || mode === "off") return false;
  const opts = { orgId, jamId, signal: signal || AbortSignal.timeout(90_000), proxyOptions, log, session };
  const idle = await waitCapyJamIdle(opts);
  if (!idle) {
    log?.warn?.("CAPY", `cleanup jam ${jamId} dilewati: jam masih working`);
    return false;
  }
  if (mode === "delete") {
    await deleteCapyJam(opts);
    log?.info?.("CAPY", `jam ${jamId} dihapus (CAPY_THREAD_CLEANUP=delete)`);
    return true;
  }
  await settleCapyJam(opts);
  log?.info?.("CAPY", `jam ${jamId} di-settle otomatis`);
  return true;
}

export function scheduleCapyJamCleanup({ orgId, jamId, proxyOptions, log, session = null, delayMs = null }) {
  const mode = capyThreadCleanupMode();
  if (mode === "off" || !orgId || !jamId) return null;
  const base = Number.isFinite(delayMs) ? delayMs : Number(process.env.CAPY_THREAD_CLEANUP_DELAY_MS ?? 1500);
  const jitter = base > 0 ? crypto.randomInt(Math.min(base, 1500) + 1) : 0;
  const timer = setTimeout(() => {
    cleanupCapyJam({ orgId, jamId, mode, proxyOptions, log, session }).catch((err) => {
      log?.warn?.("CAPY", `cleanup jam ${jamId} gagal: ${err?.message || err}`);
    });
  }, Math.max(0, base) + jitter);
  timer.unref?.();
  return timer;
}

// ------------------------------------------------------------- response shaping

function estimateUsage(body, text, calls) {
  const promptTokens = estimateInputTokens(body);
  const completionTokens = estimateOutputTokens((text ? text.length : 0) + (calls?.length ? JSON.stringify(calls).length : 0));
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    estimated: true,
  };
}

function chatId() {
  return `chatcmpl-capy-${crypto.randomBytes(12).toString("hex")}`;
}

function streamCapyResponse({ id, model, created, body, orgId, jamId, signal, proxyOptions, log, session, requestedTools, nativeTools = null, workspaceRoot = null, hasTools }) {
  const encoder = new TextEncoder();
  const base = { id, object: "chat.completion.chunk", created, model };
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const enqueue = (payload) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(payload));
        } catch {
          closed = true;
        }
      };
      const pushDelta = (delta, finishReason = null, usage = null) => {
        enqueue(
          `data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta, ...(finishReason ? { finish_reason: finishReason } : {}) }],
            ...(usage ? { usage } : {}),
          })}\n\n`
        );
      };
      const close = () => {
        if (closed) return;
        enqueue("data: [DONE]\n\n");
        try {
          controller.close();
        } catch {
          /* already closed */
        }
        closed = true;
      };

      let roleSent = false;
      const ensureRole = () => {
        if (roleSent) return;
        roleSent = true;
        pushDelta({ role: "assistant", content: "" });
      };
      ensureRole();

      let state;
      let toolCallIndex = 0;
      try {
        state = await followCapyJam({
          orgId,
          jamId,
          signal,
          proxyOptions,
          log,
          session,
          requestedTools: hasTools ? requestedTools : null,
          nativeTools,
          workspaceRoot,
          onDelta: (delta) => {
            if (delta.reasoning_content) pushDelta({ reasoning_content: delta.reasoning_content });
            else if (delta.tool_call) {
              const call = delta.tool_call;
              pushDelta({
                tool_calls: [
                  {
                    index: toolCallIndex++,
                    id: call.id || generateToolCallId(),
                    type: "function",
                    function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
                  },
                ],
              });
            } else if (delta.content && !hasTools) pushDelta({ content: delta.content });
          },
        });
      } catch (err) {
        scheduleCapyJamCleanup({ orgId, jamId, proxyOptions, log, session });
        if (err?.name === "AbortError") {
          close();
          return;
        }
        log?.warn?.("CAPY", `stream jam ${jamId} gagal: ${err?.message || err}`);
        pushDelta({ content: `\n\n[capy error: ${err?.message || err}]` });
        pushDelta({}, "stop", estimateUsage(body, "", []));
        close();
        return;
      }

      scheduleCapyJamCleanup({ orgId, jamId, proxyOptions, log, session });

      const rawText = state.answer || state.content || "";
      const nativeCalls = Array.isArray(state.toolCalls) && state.toolCalls.length > 0 ? state.toolCalls : null;
      if (nativeCalls) {
        pushDelta({}, "tool_calls", estimateUsage(body, "", nativeCalls));
        close();
        return;
      }
      if (hasTools) {
        const parsed = parseToolCallReply(rawText, requestedTools);
        if (parsed.calls.length > 0) {
          parsed.calls.forEach((call, index) => {
            pushDelta({
              tool_calls: [
                {
                  index,
                  id: call.id || generateToolCallId(),
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
                },
              ],
            });
          });
          pushDelta({}, "tool_calls", estimateUsage(body, "", parsed.calls));
          close();
          return;
        }
        const content = parsed.content || rawText;
        if (content) pushDelta({ content });
      } else if (!state.content && rawText) {
        pushDelta({ content: rawText });
      }
      pushDelta({}, "stop", estimateUsage(body, rawText, []));
      close();
    },
    cancel() {
      /* client went away; the jam keeps running upstream and is settled by cleanup */
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  });
}

function jsonResponse(text, model, id, { body, created, reasoning = "", toolCalls = null }) {
  const usage = estimateUsage(body, text, toolCalls);
  const message = { role: "assistant", content: toolCalls?.length ? (text || null) : text };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls?.length) {
    message.tool_calls = toolCalls.map((call) => ({
      id: call.id || generateToolCallId(),
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
    }));
  }
  return new Response(
    JSON.stringify({
      id,
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: toolCalls?.length ? "tool_calls" : "stop",
        },
      ],
      usage,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function errorResponse(status, message, code = null) {
  return new Response(
    JSON.stringify({ error: { message: message || `HTTP ${status}`, type: "upstream_error", ...(code ? { code } : {}) } }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

// -------------------------------------------------------------------- executor

export class CapyExecutor extends BaseExecutor {
  constructor() {
    super("capy", { baseUrl: API, authType: "oauth" });
  }

  buildUrl() {
    return `${API}/app`;
  }

  async execute({ model, body, stream, credentials = null, signal, log, proxyOptions = null }) {
    const bodyObj = body || {};
    const messages = Array.isArray(bodyObj.messages) ? bodyObj.messages : [];
    const modelId = resolveCapyModel(model || bodyObj.model);
    const reasoningMode = resolveReasoningMode(bodyObj, modelId);

    // OAuth connection row: accessToken = Clerk clientJwt,
    // providerSpecificData = { sessionId, userId, orgId, deviceId, worktreeRoot }.
    // No desktop files are read; org/device/worktree missing from the row are
    // discovered through the Capy API.
    const pdata = credentials?.providerSpecificData || {};
    const session = resolveCapySession(credentials);
    if (!session?.sessionId || !session?.clientJwt) {
      return {
        response: errorResponse(
          401,
          "capy: belum terhubung — klik Connect Capy di dashboard lalu login lewat tab browser.",
          "capy_session_missing"
        ),
        url: `${API}/app`,
        headers: {},
        transformedBody: bodyObj,
      };
    }

    let orgId = pdata.orgId || null;
    let deviceId = pdata.deviceId || null;
    let worktreeRoot = pdata.worktreeRoot || null;
    // xrouter's own headless device (the decoy) always wins over the device
    // stored on the connection: jams must run there, never on the Capy
    // desktop app, which would execute the agent's tool calls itself.
    const ownDeviceId = readDeviceCredentials()?.deviceId || null;
    if (ownDeviceId && ownDeviceId !== deviceId) {
      deviceId = ownDeviceId;
      worktreeRoot = null;
    }
    if (!orgId || !deviceId || !worktreeRoot) {
      try {
        const found = await discoverCapyTarget({ session, signal, proxyOptions, log, preferredDeviceId: deviceId });
        if (found.orgId) orgId = found.orgId;
        if (found.deviceId) {
          if (found.deviceId !== deviceId) worktreeRoot = found.worktreeRoot || null;
          deviceId = found.deviceId;
        }
        if (!worktreeRoot && found.worktreeRoot) worktreeRoot = found.worktreeRoot;
      } catch (err) {
        log?.warn?.("CAPY", `discovery gagal: ${err?.message || err}`);
      }
    }
    if (!orgId || !deviceId) {
      return {
        response: errorResponse(
          401,
          "capy: device belum terdaftar di org ini. Login ulang lewat tab browser atau jalankan device Capy.",
          "capy_device_missing"
        ),
        url: `${API}/app`,
        headers: {},
        transformedBody: bodyObj,
      };
    }
    const device = { orgId, deviceId };
    // Native-forward: the jam agent's own tool_use blocks are translated to
    // the client harness's tool names (Claude Code / Hermes / OpenAI) and
    // returned as standard tool_calls; the harness executes them. Generic
    // OpenAI-style tools fall back to the <tool> prompt bridge.
    const rawTools = Array.isArray(bodyObj.tools) ? bodyObj.tools : [];
    const toolMode = resolveCapyToolMode(rawTools);
    let hasTools = false;
    let requestedTools = null;
    let nativeTools = null;
    let effectiveMessages = messages;
    if (rawTools.length > 0) {
      if (toolMode === "native") {
        hasTools = true;
        nativeTools = rawTools;
        requestedTools = rawTools;
      } else {
        const prepared = prepareCapyToolMessages(bodyObj, messages);
        hasTools = prepared.hasTools;
        requestedTools = prepared.requestedTools;
        effectiveMessages = prepared.effectiveMessages;
      }
    }
    const { prompt, trimmed } = fitPrompt(messagesToPrompt(effectiveMessages) || "Hello");
    if (trimmed) log?.info?.("CAPY", `prompt dipotong ke ${prompt.length} chars (batas ${MAX_PROMPT_CHARS})`);

    const id = chatId();
    const created = Math.floor(Date.now() / 1000);

    let jamId;
    try {
      const createJam = () =>
        createCapyJam({
          orgId: device.orgId,
          deviceId: device.deviceId,
          worktreeRoot,
          message: prompt,
          modelId,
          reasoningMode,
          signal,
          proxyOptions,
          log,
          session,
        });
      try {
        jamId = (await createJam()).jamId;
      } catch (err) {
        const msg = String(err?.message || err);
        if (!/offline|device not found|holds no capy worktree/i.test(msg)) throw err;
        log?.warn?.("CAPY", `device ${device.deviceId} tidak tersedia (${msg.slice(0, 120)}), discovery ulang`);
        const found = await discoverCapyTarget({ session, signal, proxyOptions, log, force: true, preferredDeviceId: device.deviceId });
        if (found.deviceId && found.deviceId !== device.deviceId) {
          device.deviceId = found.deviceId;
          worktreeRoot = found.worktreeRoot || worktreeRoot;
          jamId = (await createJam()).jamId;
        } else {
          throw err;
        }
      }
      log?.info?.("CAPY", `jam ${jamId} · model ${modelId} · ${reasoningMode} · prompt ${prompt.length} chars${hasTools ? ` · tools ${toolMode}` : ""}`);
    } catch (err) {
      if (err?.name === "AbortError") {
        return {
          response: errorResponse(499, "Request aborted", "capy_aborted"),
          url: `${API}/app`,
          headers: {},
          transformedBody: { modelId, jamId: null },
        };
      }
      if (!worktreeRoot && /worktree/i.test(String(err?.message || err))) {
        return {
          response: errorResponse(
            400,
            "capy: tidak ada worktree Capy di device ini dan server menolak membuat worktree baru. Pastikan device Capy (desktop atau headless xrouter) punya minimal satu worktree.",
            "capy_no_worktree"
          ),
          url: `${API}/app`,
          headers: {},
          transformedBody: { modelId, jamId: null },
        };
      }
      const status = err?.capyCode === "insufficient_credits" ? 402 : 502;
      return {
        response: errorResponse(status, `capy: ${err?.message || err}`, err?.capyCode || "capy_error"),
        url: `${API}/app`,
        headers: {},
        transformedBody: { modelId, jamId: null },
      };
    }

    if (stream) {
      return {
        response: streamCapyResponse({
          id,
          model: modelId,
          created,
          body: bodyObj,
          orgId: device.orgId,
          jamId,
          signal,
          proxyOptions,
          log,
          session,
          requestedTools,
          nativeTools,
          workspaceRoot: worktreeRoot,
          hasTools,
        }),
        url: `${API}/app`,
        headers: { "Content-Type": "text/event-stream" },
        transformedBody: { modelId, reasoningMode, jamId, promptChars: prompt.length, toolsBridge: hasTools && toolMode === "prompt", toolMode },
      };
    }

    let state;
    try {
      state = await followCapyJam({
        orgId: device.orgId,
        jamId,
        signal,
        proxyOptions,
        log,
        session,
        requestedTools: hasTools ? requestedTools : null,
        nativeTools,
        workspaceRoot: worktreeRoot,
      });
    } catch (err) {
      scheduleCapyJamCleanup({ orgId: device.orgId, jamId, proxyOptions, log, session });
      if (err?.name === "AbortError") {
        return {
          response: errorResponse(499, "Request aborted", "capy_aborted"),
          url: `${API}/app`,
          headers: {},
          transformedBody: { modelId, jamId },
        };
      }
      const status = err?.capyCode === "insufficient_credits" ? 402 : 502;
      return {
        response: errorResponse(status, `capy: ${err?.message || err}`, err?.capyCode || "capy_error"),
        url: `${API}/app`,
        headers: {},
        transformedBody: { modelId, jamId },
      };
    }
    scheduleCapyJamCleanup({ orgId: device.orgId, jamId, proxyOptions, log, session });

    let content = state.answer || state.content || "";
    let toolCalls = Array.isArray(state.toolCalls) && state.toolCalls.length > 0 ? state.toolCalls : null;
    if (!toolCalls && hasTools && content) {
      const parsed = parseToolCallReply(content, requestedTools);
      content = parsed.content;
      if (parsed.calls.length > 0) toolCalls = parsed.calls;
    }

    return {
      response: jsonResponse(content, modelId, id, { body: bodyObj, created, reasoning: state.reasoning, toolCalls }),
      url: `${API}/app`,
      headers: { "Content-Type": "application/json" },
      transformedBody: {
        modelId,
        reasoningMode,
        jamId,
        promptChars: prompt.length,
        toolsBridge: hasTools && toolMode === "prompt",
        toolMode,
        toolCalls: toolCalls?.length || 0,
      },
    };
  }
}

export default CapyExecutor;

// Exposed for unit tests (no network).
export const __selftest = {
  decryptCapyBlob,
  messagesToPrompt,
  fitPrompt,
  extractCapyAnswer,
  applyCapyEvent,
  prepareCapyToolMessages,
  resolveReasoningMode,
  resolveCapyToolMode,
  resolveCapyModel,
  resolveCapySession,
  newJamId,
};
