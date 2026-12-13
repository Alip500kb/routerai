// BlockRun (blockrun.ai) - keyless OpenAI-compatible gateway.
//
// Auth: NONE. Measured 2026-11-20 against https://blockrun.ai/api/v1/chat/completions:
//   no Authorization header      -> HTTP 200
//   Authorization: Bearer public -> HTTP 200
//   Authorization: Bearer <junk> -> HTTP 200
// so the free tier is account-less. That is what puts this entry in `category:
// "free"` with `noAuth: true`: the noAuth branch in src/sse/services/auth.js
// injects the virtual connection (accessToken "public") that carries the proxy
// pool picked from settings.providerStrategies.blockrun, and chatCore skips the
// 401/403 refresh path for it.
//
// Paid ids on the same host answer HTTP 402 with an x402 payment challenge
// (`{"x402Version":2,"accepts":[{"scheme":"exact","network":"eip155:8453",...}]}`),
// so only the free tier is advertised here; modelsFetcher re-reads
// billing_mode/available from the live catalogue and keeps the list current.
export default {
  id: "blockrun",
  priority: 46,
  hasFree: true,
  alias: "brn",
  uiAlias: "brn",
  aliases: ["blockrun-ai", "blockrunai"],
  display: {
    name: "BlockRun Free",
    icon: "bolt",
    color: "#0EA5E9",
    textIcon: "BR",
    website: "https://blockrun.ai",
  },
  category: "free",
  noAuth: true,
  authType: "none",
  serviceKinds: ["llm"],
  authHint: "No account, no API key. Free tier is keyless; paid ids on the same host answer HTTP 402 with an x402 payment challenge.",
  transport: {
    baseUrl: "https://blockrun.ai/api/v1/chat/completions",
    format: "openai",
    noAuth: true,
    validateUrl: "https://blockrun.ai/api/v1/models",
  },
  // Seed from GET /v1/models (2026-11-20). Ids carry the vendor prefix and keep
  // it on the wire: `brn/nvidia/nemotron-3.5-bolt` -> body model
  // "nvidia/nemotron-3.5-bolt". The live catalogue is the source of truth;
  // passthroughModels lets a newly published free id work without a rebuild.
  models: [
    { id: "nvidia/nemotron-3.5-lightning", name: "Nemotron 3.5 Lightning (BlockRun)", contextLength: 1000000 },
    { id: "nvidia/nemotron-3-ultra-550b", name: "Nemotron 3 Ultra 550B (BlockRun)", contextLength: 1000000 },
    { id: "nvidia/minimax-m3.1-flash", name: "MiniMax M3.1 Flash (BlockRun)", contextLength: 1048576 },
    { id: "nvidia/nemotron-3.5-bolt", name: "Nemotron 3.5 Bolt (BlockRun)", contextLength: 131072 },
    { id: "nvidia/nemotron-3-super-120b", name: "Nemotron 3 Super 120B (BlockRun)", contextLength: 131072 },
    { id: "poolside/laguna-xs-2.1", name: "Laguna XS 2.1 (BlockRun)", contextLength: 131072 },
    // Listed by the catalogue but flagged available:false at the measured time;
    // kept so a model that flips back on is callable without a rebuild.
    { id: "cohere/north-mini-code", name: "North Mini Code (BlockRun)", contextLength: 256000 },
    { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", name: "Nemotron 3 Nano Omni 30B (BlockRun)", contextLength: 256000 },
    { id: "nvidia/muse-glimmer-30b", name: "Muse Glimmer 30B (BlockRun)", contextLength: 131072 },
  ],
  modelsFetcher: { url: "https://blockrun.ai/api/v1/models", type: "blockrun-free" },
  passthroughModels: true,
};
