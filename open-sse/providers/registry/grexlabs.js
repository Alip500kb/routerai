// GrexLabs (api.grexlabs.in) - keyless OpenRouter-style aggregator.
//
// Auth: NONE for the `:free` tier. Measured 2026-11-26 against
// https://api.grexlabs.in/v1/chat/completions:
//   no Authorization header          -> HTTP 200 for `<vendor/model>:free` ids
//   Authorization: Bearer public     -> HTTP 200 (same)
//   paid id (e.g. "auto", "openai/gpt-4o") without a key -> HTTP 403 body:
//   "This model requires a valid GrexLabs API key (sk-gl-...). With no key,
//   an unknown key, or a revoked key, only free \":free\" models work"
// so the whole catalogue IS reachable without a key, but only `:free` ids
// actually answer - that is why this entry is `category: "free"` with
// `noAuth: true`: the noAuth branch in src/sse/services/auth.js injects the
// virtual connection (accessToken "public") that carries the proxy pool picked
// from settings.providerStrategies.grexlabs, and chatCore skips the 401/403
// refresh path for it.
//
// Wire format is OpenAI Chat Completions with the OpenRouter-style reasoning
// extension: assistant messages carry `reasoning` (string) plus
// `reasoning_details[]`; streaming chunks put the same fields inside
// `delta`. Native tool calling works (measured finish_reason "tool_calls"
// with valid arguments on google/gemini-3.2-flash:free). `reasoning_effort:
// "none"` is accepted and suppresses the reasoning field (measured).
//
// Catalogue: GET /v1/models returns OpenRouter-shaped entries
// { id, name, context_length, pricing:{prompt,completion}, free } - 314 ids
// total, 31 `:free` at measurement time. modelsFetcher re-reads the live
// catalogue and keeps the free list current; passthroughModels lets a newly
// published `:free` id work without a rebuild.
export default {
  id: "grexlabs",
  priority: 47,
  hasFree: true,
  alias: "grex",
  uiAlias: "grex",
  aliases: ["grexlabs-free", "grex-free"],
  display: {
    name: "GrexLabs Free",
    icon: "hub",
    color: "#10B981",
    textIcon: "GX",
    website: "https://www.grexlabs.in",
  },
  category: "free",
  noAuth: true,
  authType: "none",
  serviceKinds: ["llm"],
  authHint: "No account, no API key. Only `:free` model ids answer without a key; paid ids return HTTP 403.",
  transport: {
    baseUrl: "https://api.grexlabs.in/v1/chat/completions",
    format: "openai",
    noAuth: true,
    validateUrl: "https://api.grexlabs.in/v1/models",
    thinkingFormat: "openai",
  },
  // Seed from GET /v1/models (2026-11-26), free ids only, context_length as
  // published. The live catalogue is the source of truth.
  models: [
    { id: "google/gemini-4-pro:free", name: "Gemini 4 Pro (Free)", contextLength: 2000000 },
    { id: "openai/gpt-5.5:free", name: "GPT 5.5 (Free)", contextLength: 1100000 },
    { id: "google/gemini-3.2-flash:free", name: "Gemini 3.2 Flash (Free)", contextLength: 1048576 },
    { id: "anthropic/claude-opus-5:free", name: "Claude Opus 5 (Free)", contextLength: 1000000 },
    { id: "alibaba/qwen4-max:free", name: "Qwen4 Max (Free)", contextLength: 1000000 },
    { id: "meta/llama-4-maverick:free", name: "Llama 4 Maverick (Free)", contextLength: 1000000 },
    { id: "openai/gpt-5.6:free", name: "GPT-5.6 (Free)", contextLength: 400000 },
    { id: "moonshotai/kimi-k4:free", name: "Kimi K4 (Free)", contextLength: 262144 },
    { id: "nvidia/nemotron-3-ultra-550b-a55b:free", name: "Nemotron 3 Ultra 550B A55B (Free)", contextLength: 262144 },
    { id: "google/gemma-4-31b-it:free", name: "Gemma 4 31B IT (Free)", contextLength: 262144 },
    { id: "google/gemma-4-26b-a4b-it:free", name: "Gemma 4 26B A4B IT (Free)", contextLength: 262144 },
    { id: "x_ai/grok-5:free", name: "Grok 5 (Free)", contextLength: 256000 },
    { id: "deepseek/deepseek-v4:free", name: "DeepSeek V4 (Free)", contextLength: 200000 },
    { id: "openai/o3-pro:free", name: "o3 Pro (Free)", contextLength: 200000 },
    { id: "anthropic/claude-sonnet-5:free", name: "Claude Sonnet 5 (Free)", contextLength: 200000 },
    { id: "zhipu/glm-5.3:free", name: "GLM-5.3 (Free)", contextLength: 200000 },
    { id: "deepseek/deepseek-r2:free", name: "DeepSeek R2 (Free)", contextLength: 163840 },
    { id: "auto:free", name: "Auto Free - auto-pick, no key (Free)", contextLength: 131072 },
    { id: "nvidia/nemotron-3-ultra-550b:free", name: "Nemotron 3 Ultra 550B (Free)", contextLength: 131072 },
    { id: "meta/llama-3.2-3b:free", name: "Llama 3.2 3B (Free)", contextLength: 131072 },
    { id: "google/gemma-3-4b:free", name: "Gemma 3 4B (Free)", contextLength: 131072 },
    { id: "baidu/ernie-5.5-flash-preview:free", name: "ERNIE 5.5 Flash Preview (Free)", contextLength: 131072 },
    { id: "nvidia/nemotron-3.5-super-vl:free", name: "Nemotron 3.5 Super VL (Free)", contextLength: 131072 },
    { id: "nvidia/nemotron-3.5-lightning:free", name: "Nemotron 3.5 Lightning (Free)", contextLength: 131072 },
    { id: "particle-ai/particle-1:free", name: "Particle 1 (Free)", contextLength: 131072 },
    { id: "inclusionai/ling-3.2-flash:free", name: "Ling 3.2 Flash (Free)", contextLength: 131072 },
    { id: "recursive/flint-v1.0:free", name: "Flint v1.0 (Free)", contextLength: 131072 },
    { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", name: "Nemotron 3 Nano Omni 30B (Free)", contextLength: 131072 },
    { id: "mistralai/mistral-large-3:free", name: "Mistral Large 3 (Free)", contextLength: 128000 },
    { id: "mistralai/mistral-small-2409:free", name: "Mistral Small 2409 (Free)", contextLength: 32768 },
    { id: "meta/llama-3-70b:free", name: "Llama 3 70B (Free)", contextLength: 8192 },
  ],
  modelsFetcher: { url: "https://api.grexlabs.in/v1/models", type: "grexlabs-free" },
  passthroughModels: true,
};
