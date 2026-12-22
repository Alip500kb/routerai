export default {
  id: "yuanbao-web",
  priority: 148,
  alias: "yuanbao-web",
  aliases: ["ybw", "tencent-yuanbao"],
  uiAlias: "ybw",
  display: {
    name: "Tencent Yuanbao Web",
    icon: "bolt",
    color: "#0052D9",
    textIcon: "YBW",
    website: "https://yuanbao.tencent.com",
    notice: {
      apiKeyUrl: "https://yuanbao.tencent.com",
    },
  },
  category: "webCookie",
  authType: "cookie",
  authHint:
    "Paste the yuanbao.tencent.com cookie pair: hy_user=...; hy_token=... (DevTools -> Application -> Cookies -> .tencent.com)",
  transport: {
    baseUrl: "https://yuanbao.tencent.com/api",
    format: "openai",
    authType: "cookie",
    auth: { header: "Cookie", scheme: "raw" },
  },
  // Seed catalogue. The live list comes from POST /api/agent/model/list
  // (measured 2026-12-22: hunyuan_gpt_175B_0404 "Hy4", hunyuan_t1 "深度思考",
  // deep_seek_v3 "DeepSeek", deep_seek "深度思考") through the yuanbao-web live
  // resolver; these four ids are the same set and double as the offline seed.
  models: [
    { id: "hunyuan", name: "Hy4 (via Yuanbao)", upstreamId: "hunyuan_gpt_175B_0404" },
    { id: "hunyuan-t1", name: "Hunyuan T1 深度思考 (via Yuanbao)", upstreamId: "hunyuan_t1" },
    { id: "deepseek-v3", name: "DeepSeek (via Yuanbao)", upstreamId: "deep_seek_v3" },
    { id: "deepseek-r1", name: "DeepSeek 深度思考 (via Yuanbao)", upstreamId: "deep_seek" },
  ],
  passthroughModels: true,
};
