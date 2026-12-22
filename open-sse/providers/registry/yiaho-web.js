// Yiaho (www.yiaho.com) — keyless web lane.
//
// A WordPress site running AI Engine Pro (MeowApps MWAI) with anonymous chat
// bots. No account, no API key: the executor mints the site's own anonymous
// session (o2s-chl WAF cookie + mwai_session_id + restNonce) and submits to
// POST /wp-json/mwai-ui/v1/chats/submit.
//
// The "models" below are MWAI botIds measured on the live site (2026-12-22).
// They are NOT vendor model ids: the site routes each botId to whatever
// environment its admin configured. An unknown botId falls back to the default
// bot. Only `deepseek` has its own context; the others answer from their own
// bot prompt (measured prompt_tokens 219-494 vs 210 for the default bot).
export default {
  id: "yiaho-web",
  priority: 45,
  hasFree: true,
  alias: "yhw",
  uiAlias: "yhw",
  aliases: ["yiaho", "yiaho-web", "yiaho-cookie"],
  display: {
    name: "Yiaho Web (keyless)",
    icon: "smart_toy",
    color: "#7C3AED",
    textIcon: "YH",
    website: "https://www.yiaho.com",
  },
  category: "free",
  noAuth: true,
  authType: "none",
  serviceKinds: ["llm"],
  authHint: "No account, no API key. The gateway mints the site's anonymous MWAI session on its own.",
  transport: {
    baseUrl: "https://www.yiaho.com/wp-json/mwai-ui/v1/chats/submit",
    format: "openai",
    noAuth: true,
    authType: "none",
  },
  // Seed catalogue = the botIds measured on the site. passthroughModels lets a
  // newly published botId work without a rebuild.
  models: [
    { id: "deepseek", name: "DeepSeek (Yiaho bot)", contextLength: 128000 },
    { id: "gpt-6-luna", name: "GPT-6 Luna (Yiaho bot)", contextLength: 128000 },
    { id: "gpt-5-6", name: "GPT 5.6 (Yiaho bot)", contextLength: 128000 },
    { id: "chatgpt-5-agi", name: "ChatGPT AGI (Yiaho bot)", contextLength: 128000 },
    { id: "grok-4", name: "Grok 4.20 (Yiaho bot)", contextLength: 128000 },
  ],
  passthroughModels: true,
};
