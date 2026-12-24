// Capy (capy.ai) — OAuth lewat sesi desktop Capy.
//
// Capy adalah IDE-agent berbasis Electron (Scrapybara, Inc). Tidak ada API key
// publik untuk LLM: inference berjalan di "jam" (thread) yang menempel pada
// device terdaftar milik user, dan model dibayar dari kredit org. Katalog
// /app/models?orgId= (diukur 2026-12-24) berisi 73 model, plus 3 model
// "free with ads" saat request membawa header fitur desktop
// `x-capy-client-features: ...,ads-models,...`:
//
//   particle/particle-1                  — pricing 0/0, optionalAds true
//   deepseek/deepseek-v4.1-flash-1214-ads — pricing 0/0, ads true
//   deepseek/deepseek-v4.1-flash-ads      — pricing 0/0, ads true
//   zai/glm-5.3-flash-ads                 — pricing 0/0, ads true
//
// Model ads hanya bisa dipakai kalau IP/region akun memenuhi syarat: upstream
// menjawab `ads: true, unavailable: null` (boleh) atau `unavailable: "region"`
// (ditolak). Resolver live (open-sse/services/capyModels.js) membaca sinyal
// itu dan hanya menandai `isFree` untuk yang eligible; modelsFetcher di bawah
// meneruskan hasilnya ke picker & halaman provider.
//
// Alur OAuth (dashboard -> Connect Capy):
//   POST /api/oauth/capy { action: "start" } membaca sesi desktop Capy
//   (~/.config/Capy/session-credential.json, Electron safeStorage basic_text),
//   memvalidasi lewat Clerk + api.capy.ai, lalu menyimpan baris koneksi
//   authType "oauth": accessToken = clientJwt Clerk, providerSpecificData =
//   { sessionId, userId, orgId, deviceId, worktreeRoot }.
//
// Protokol (semua terukur pada capy-desktop 0.13.2, linux x86_64):
//
//   auth   : session-credential.json (Electron safeStorage, linux basic_text:
//            AES-128-CBC key PBKDF2-HMAC-SHA1("peanuts","saltysalt",1) 16 B,
//            prefix "v10"). Isinya client JWT Clerk.
//   token  : POST https://clerk.capy.ai/v1/client/sessions/<sid>/tokens
//            Cookie: __client=<clientJwt>, Origin: https://capy.ai,
//            __clerk_api_version: 2026-08-20, _clerk_js_version: 6.43.1
//            -> JWT dengan azp="https://capy.ai", exp = iat + 60 s.
//            Tanpa azp (mint via Authorization) api.capy.ai menjawab 401
//            {"_tag":"capy/Unauthorized"}.
//   api    : https://api.capy.ai/app/*   Authorization: Bearer <sessionJwt>
//   katalog: GET /app/models?orgId=<org>
//   chat   : POST /app/orgs/<org>/jams            (jam device; wajib device.workspace)
//            POST /app/orgs/<org>/jams/<jam>/message  (model di sini, bukan di create)
//            GET  /app/orgs/<org>/jams/<jam>/events?limit=N  (poll jawaban)
//
// Transport "openai" di sini bukan berarti upstream-nya OpenAI: executor capy
// yang menerjemahkan chat.completion -> jam -> teks.
import { CAPY_CATALOG } from "../capyCatalog.js";

const models = CAPY_CATALOG.map((m) => ({
  id: m.id,
  name: m.name,
  contextLength: m.context,
  maxOutput: m.output,
  ...(m.efforts.length > 0 ? { reasoning: true, thinkingLevels: m.efforts } : {}),
  ...(m.free ? { isFree: true } : {}),
  ...(m.ads ? { ads: true } : {}),
}));

export default {
  id: "capy",
  priority: 46,
  hasFree: true,
  alias: "capy",
  uiAlias: "capy",
  aliases: ["capy-ai", "capy-desktop", "capy-session", "cpy"],
  display: {
    name: "Capy",
    icon: "smart_toy",
    color: "#0A0A0C",
    textIcon: "CPY",
    website: "https://capy.ai",
  },
  category: "oauth",
  authType: "oauth",
  hasOAuth: true,
  authModes: ["oauth"],
  authHint:
    "Connect sesi Capy desktop: login di aplikasi Capy (device tunnel online) lalu klik Connect. " +
    "Gateway membaca ~/.config/Capy/session-credential.json + device-credentials.json dan menyimpannya sebagai koneksi OAuth.",
  serviceKinds: ["llm"],
  transport: {
    baseUrl: "https://api.capy.ai/app",
    format: "openai",
    headers: {
      origin: "https://capy.ai",
      "User-Agent": "capy-desktop/0.13.2",
    },
  },
  // Katalog lengkap dari GET /app/models?orgId= (76 model termasuk 3 ads,
  // 2026-12-24). passthroughModels membiarkan model baru tetap bisa dipanggil
  // sebelum katalog di-refresh; tanpa kredit upstream menjawab
  // insufficient_credits.
  models,
  passthroughModels: true,
  // Live catalogue via the OAuth connection's Clerk session (server-side
  // resolver in suggested-models/filters.js): decides per IP/region whether
  // the free-with-ads DeepSeek/GLM models are eligible and carries `isFree`.
  modelsFetcher: { url: "https://api.capy.ai/app/models", type: "capy-free" },
};
