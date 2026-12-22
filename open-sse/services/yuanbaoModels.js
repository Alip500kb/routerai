// Live model catalogue for Tencent Yuanbao Web (yuanbao.tencent.com).
//
// The registry seed carries four ids; the real catalogue is served by
// POST /api/agent/model/list with the account's hy_user + hy_token cookie
// (measured 2026-12-22: hunyuan_gpt_175B_0404 "Hy4" + sub hunyuan_t1,
// deep_seek_v3 "DeepSeek" + sub deep_seek). The call needs no QIMEI signature
// (unsigned answers 200), so the resolver stays a plain fetch and can run from
// /v1/models, the dashboard "fetch models" button and the background catalog
// refresh alike.

const YUANBAO_BASE = "https://yuanbao.tencent.com";
const MODEL_LIST_URL = `${YUANBAO_BASE}/api/agent/model/list`;
const DEFAULT_AGENT_ID = "naQivTmsDa";
const DEFAULT_WEB_VERSION = "2.87.2";
const DEFAULT_COMMIT_TAG = "02746073";
const CLIENT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

/**
 * Parse the stored credential into { hyUser, hyToken, agentId }.
 * Accepts "hy_user=..; hy_token=..", a JSON blob, or a bare "user:token" pair.
 */
export function parseYuanbaoCookie(rawValue, providerSpecificData = {}) {
  const psd = providerSpecificData || {};
  let hyUser = typeof psd.hyUser === "string" ? psd.hyUser.trim() : "";
  let hyToken = typeof psd.hyToken === "string" ? psd.hyToken.trim() : "";
  let agentId = typeof psd.agentId === "string" && psd.agentId.trim() ? psd.agentId.trim() : "";

  const raw = String(rawValue ?? "").trim();
  if (raw) {
    if (raw.startsWith("{") && raw.endsWith("}")) {
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed.hy_user === "string") hyUser = parsed.hy_user.trim();
        if (typeof parsed.hy_token === "string") hyToken = parsed.hy_token.trim();
        if (typeof parsed.agentId === "string" && parsed.agentId.trim()) agentId = parsed.agentId.trim();
      } catch {
        /* not JSON */
      }
    }
    if (!hyUser || !hyToken) {
      const u = raw.match(/(?:^|[;\s])hy_user=([^;\s]+)/);
      const t = raw.match(/(?:^|[;\s])hy_token=([^;\s]+)/);
      if (u) hyUser = u[1].trim();
      if (t) hyToken = t[1].trim();
    }
    if (!hyUser && !hyToken && raw.includes("=") && !raw.startsWith("{")) {
      // "hy_user=..; hy_token=.." handled above; a bare cookie header with
      // other names is not a yuanbao credential.
    }
    if (!hyToken && !raw.includes("=") && raw.includes(":")) {
      const [u, t] = raw.split(":", 2);
      if (u && t) {
        hyUser = hyUser || u.trim();
        hyToken = t.trim();
      }
    }
    if (!hyToken && !hyUser && !raw.includes("=")) hyToken = raw;
  }

  return {
    hyUser,
    hyToken,
    agentId: agentId || DEFAULT_AGENT_ID,
    webVersion: typeof psd.webVersion === "string" && psd.webVersion ? psd.webVersion : DEFAULT_WEB_VERSION,
    commitTag: typeof psd.commitTag === "string" && psd.commitTag ? psd.commitTag : DEFAULT_COMMIT_TAG,
    baseUrl: typeof psd.baseUrl === "string" && psd.baseUrl.trim() ? psd.baseUrl.trim() : "",
  };
}

export function yuanbaoBase(creds) {
  const override = typeof creds?.baseUrl === "string" ? creds.baseUrl.trim().replace(/\/$/, "") : "";
  return override || YUANBAO_BASE;
}

export function yuanbaoModelListHeaders(creds) {
  return {
    Cookie: `hy_source=web; hy_user=${creds.hyUser}; hy_token=${creds.hyToken}`,
    "Content-Type": "application/json",
    "User-Agent": CLIENT_UA,
    Origin: yuanbaoBase(creds),
    Referer: `${yuanbaoBase(creds)}/chat/${creds.agentId}`,
    chat_version: "v1",
    "x-agentid": creds.agentId,
    "x-id": creds.hyUser,
    "t-userid": creds.hyUser,
    "x-requested-with": "XMLHttpRequest",
    "x-source": "web",
    "x-platform": "win",
    "x-language": "zh-CN",
    "x-webversion": creds.webVersion,
    "x-commit-tag": creds.commitTag,
    "x-instance-id": "5",
    "x-ybuitest": "0",
    "x-webdriver": "0",
    "x-web-third-source": "main",
    "x-os-version": "Windows(10)-Blink",
    Accept: "application/json, text/plain, */*",
  };
}

/** Walk modelList + subModelList depth-first into flat {id,name,description}. */
export function normalizeYuanbaoModelList(json) {
  const top = Array.isArray(json?.modelList)
    ? json.modelList
    : Array.isArray(json?.data?.modelList)
      ? json.data.modelList
      : [];
  const out = [];
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    const id = typeof node.chatModelId === "string" ? node.chatModelId.trim() : "";
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push({
        id,
        name: typeof node.modelName === "string" && node.modelName ? node.modelName : id,
        description: typeof node.modelDesc === "string" ? node.modelDesc : "",
      });
    }
    if (Array.isArray(node.subModelList)) for (const sub of node.subModelList) walk(sub);
  };
  for (const node of top) walk(node);
  return out;
}

/**
 * Resolve the live catalogue for a connection record.
 * Returns [{ id, name, description }] or throws on a non-2xx answer.
 */
export async function resolveYuanbaoModels(connection, { signal = null, timeoutMs = 8000 } = {}) {
  const creds = parseYuanbaoCookie(
    connection?.apiKey ?? connection?.token ?? connection?.accessToken,
    connection?.providerSpecificData || {}
  );
  if (!creds.hyUser || !creds.hyToken) {
    throw new Error("yuanbao-web: connection has no hy_user/hy_token cookie pair");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const composite = signal
    ? (() => {
        const c = new AbortController();
        const abort = () => c.abort();
        signal.addEventListener?.("abort", abort, { once: true });
        controller.signal.addEventListener("abort", abort, { once: true });
        return c.signal;
      })()
    : controller.signal;
  try {
    const resp = await fetch(`${yuanbaoBase(creds)}/api/agent/model/list`, {
      method: "POST",
      headers: yuanbaoModelListHeaders(creds),
      body: JSON.stringify({ agentId: creds.agentId }),
      signal: composite,
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`yuanbao model list HTTP ${resp.status}: ${text.slice(0, 160)}`);
    }
    const json = await resp.json();
    return normalizeYuanbaoModelList(json);
  } finally {
    clearTimeout(timer);
  }
}
