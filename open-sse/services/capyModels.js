// Live model catalogue for Capy (capy.ai).
//
// The registry seed carries the 76 models measured on 2026-12-24; the account's
// own catalogue is GET https://api.capy.ai/app/models?orgId=<org> with the
// Clerk session JWT minted from the OAuth connection (accessToken = clientJwt,
// providerSpecificData.sessionId). The resolver keeps /v1/models and the
// dashboard "fetch models" button in sync when Capy adds or retires models.
//
// Free-with-ads models (DeepSeek V4.1 Flash / GLM-5.3-Flash `-ads` ids) only
// appear when the request carries the desktop client's feature header
// `x-capy-client-features: ...,ads-models,...`. The upstream then answers
// `ads: true` with `unavailable: null` when this IP/region qualifies, or
// `unavailable: "region"` when it does not — the same signal the desktop app
// uses to show "Free with ads" vs the region-locked dialog. The resolver
// mirrors that: only eligible ads models are marked `isFree`.

import { mintCapySessionJwt, capyClientHeaders } from "../executors/capy.js";

const API = "https://api.capy.ai";
const ORIGIN = "https://capy.ai";
const DESKTOP_UA = "capy-desktop/0.13.2";

/**
 * Normalize the upstream /app/models payload into the registry model shape.
 * Accepts the raw array (or { models: [...] }).
 */
export function normalizeCapyModelList(payload) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.models) ? payload.models : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const id = typeof raw?.id === "string" ? raw.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const limits = raw.limits || {};
    const pricing = raw.pricing || {};
    const efforts = Array.isArray(raw.efforts) ? raw.efforts.filter((e) => typeof e === "string" && e) : [];
    const ads = raw.ads === true;
    const optionalAds = raw.optionalAds === true;
    const unavailable = typeof raw.unavailable === "string" && raw.unavailable ? raw.unavailable : undefined;
    // Free = zero price and actually servable here. A region-locked ads model
    // is priced 0/0 but cannot run, so it must not wear the free badge.
    const free = pricing.input === 0 && pricing.output === 0 && !unavailable;
    out.push({
      id,
      name: typeof raw.name === "string" && raw.name ? raw.name : id,
      contextLength: Number.isFinite(limits.context) ? limits.context : undefined,
      maxOutput: Number.isFinite(limits.output) ? limits.output : undefined,
      ...(typeof raw.defaultEffort === "string" && raw.defaultEffort ? { defaultEffort: raw.defaultEffort } : {}),
      ...(efforts.length > 0 ? { reasoning: true, thinkingLevels: efforts } : {}),
      ...(free ? { isFree: true } : {}),
      ...(ads ? { ads: true } : {}),
      ...(optionalAds ? { optionalAds: true } : {}),
      ...(unavailable ? { unavailable } : {}),
    });
  }
  return out;
}

/**
 * Resolve the live catalogue for one Capy OAuth connection.
 * Returns [] when the connection lacks session/org data or the call fails.
 */
export async function resolveCapyModels(conn, { timeoutMs = 8000 } = {}) {
  const psd = conn?.providerSpecificData || {};
  const sessionId = psd.sessionId;
  const clientJwt = conn?.accessToken;
  const orgId = psd.orgId;
  if (!sessionId || !clientJwt || !orgId) return [];

  try {
    const jwt = await mintCapySessionJwt({
      session: { sessionId, clientJwt, userId: psd.userId || null },
    });
    const res = await fetch(`${API}/app/models?orgId=${encodeURIComponent(orgId)}`, {
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/json",
        Origin: ORIGIN,
        "User-Agent": DESKTOP_UA,
        ...capyClientHeaders(),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const json = await res.json();
    return normalizeCapyModelList(json);
  } catch {
    return [];
  }
}

// Listing routes (/v1/models, the dashboard picker) call this on every open;
// one upstream lookup per connection per TTL keeps them fast and keeps the
// request count on Capy's side low. Failures are not cached.
const liveCatalogCache = new Map(); // connection key -> { models, expiresAt }

export function clearCapyModelsCache() {
  liveCatalogCache.clear();
}

export async function resolveCapyModelsCached(conn, { ttlMs = 5 * 60 * 1000, timeoutMs = 8000 } = {}) {
  const key = conn?.id || conn?.providerSpecificData?.sessionId || conn?.accessToken || "capy";
  const hit = liveCatalogCache.get(key);
  if (hit && Date.now() < hit.expiresAt) return hit.models;
  const models = await resolveCapyModels(conn, { timeoutMs });
  if (models.length > 0) {
    liveCatalogCache.set(key, { models, expiresAt: Date.now() + ttlMs });
  }
  return models;
}
