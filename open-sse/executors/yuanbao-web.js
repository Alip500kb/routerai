// Tencent Yuanbao Web executor (yuanbao.tencent.com, category webCookie).
//
// The web backend is a RAG-style chat endpoint behind a browser session: it
// takes one plain-text `prompt` per POST /api/chat/{conversationId} and answers
// with an SSE stream of `{"type":"text","msg":"..."}` / `{"type":"think",...}`
// frames. It has no native tool protocol, so tool calling is bridged the same
// way DeepSeek Web does it: the OpenAI `tools[]` catalogue is serialised into
// the prompt (deepseekWebToolBridge.buildToolSystemPrompt) and the model's reply
// is parsed back into `tool_calls` (parseToolCallReply). Multi-turn agent loops
// (Claude Code, Hermes) therefore work with the full history the client sends:
// every request flattens the transcript, including assistant `tool_calls` and
// `tool` results, in place.
//
// Protocol facts (measured 2026-12-22 against a live session):
//   POST /api/user/agent/conversation/create   {"agentId":"naQivTmsDa"} -> {"id": cid}
//   POST /api/chat/{cid}                        body below -> text/event-stream
//   POST /api/agent/model/list                  {"agentId":"naQivTmsDa"} -> {"modelList":[...]}
//   POST /api/user/agent/conversation/v1/clear  {"conversationIds":[cid],...}
//
// Signing: /api/user/agent/conversation/create and /api/chat/* require the
// QIMEI-derived headers (X-Uskey / X-Bus-Params-Md5 / X-Timestamp) in addition
// to the hy_user + hy_token cookie. The signer is the webpack module subtree
// dumped from the web client (open-sse/lib/yuanbao-qimei, MIT, see its LICENSE)
// and is loaded lazily so a missing copy degrades to an unsigned request instead
// of failing the import.

import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { BaseExecutor } from "./base.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import {
  hasTools,
  resolveToolChoice,
  buildToolSystemPrompt,
  stripInjectedToolContract,
  buildToolTranscript,
  parseToolCallReply,
  emitToolCallChunks,
  buildToolCallResponse,
  looksLikeUnexecutedIntent,
  scrubThinkingText,
} from "./deepseekWebToolBridge.js";
import { parseYuanbaoCookie, resolveYuanbaoModels } from "../services/yuanbaoModels.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const YUANBAO_BASE = "https://yuanbao.tencent.com";
// A connection may override the origin (providerSpecificData.baseUrl) so a
// local replica / mock upstream can exercise the full path without touching
// the real account. Everything else (paths, headers, body) stays identical.
function baseOf(creds) {
  const override = typeof creds?.baseUrl === "string" ? creds.baseUrl.trim().replace(/\/$/, "") : "";
  return override || YUANBAO_BASE;
}
const CREATE_URL = (creds) => `${baseOf(creds)}/api/user/agent/conversation/create`;
const CLEAR_URL = (creds) => `${baseOf(creds)}/api/user/agent/conversation/v1/clear`;
const MODEL_LIST_URL = (creds) => `${baseOf(creds)}/api/agent/model/list`;
const CHAT_URL = (cid, creds) => `${baseOf(creds)}/api/chat/${cid}`;

const DEFAULT_AGENT_ID = "naQivTmsDa";
const DEFAULT_WEB_VERSION = "2.87.2";
const DEFAULT_COMMIT_TAG = "02746073";

const CLIENT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

// Prompt budget, in estimated tokens (see estimateYuanbaoWebTokens). The web
// input cap is not published; the DeepSeek sibling rejects at ~32k tokens, so
// stay under that and let the fitter trim oldest turns when over.
const YUANBAO_WEB_TOKEN_BUDGET = Number(process.env.YUANBAO_WEB_TOKEN_BUDGET || 24000);

const UNEXECUTED_INTENT_NUDGE =
  "You wrote that you would use a tool but did not emit a tool call. " +
  "Emit the tool call NOW as a <tool>{\"name\": \"<tool_name>\", \"arguments\": { ... }}</tool> block " +
  "and nothing else. Do not explain.";

// ---------------------------------------------------------------- credentials

/**
 * Parse the stored credential. Accepted shapes, in order:
 *   - raw cookie header: "hy_source=web; hy_user=...; hy_token=..."
 *   - JSON: {"hy_user":"...","hy_token":"...","agentId":"..."}
 *   - bare "hy_user:hy_token" pair
 *   - bare hy_token with hy_user supplied via providerSpecificData.hyUser
 */
export function extractYuanbaoCredentials(rawValue, providerSpecificData = {}) {
  const psd = providerSpecificData || {};
  const parsed = parseYuanbaoCookie(rawValue, psd);
  // The shared parser accepts the cookie header, a JSON blob and a bare
  // "user:token" pair; the executor additionally keeps hyUser/hyToken passed
  // separately on the connection.
  return {
    hyUser: parsed.hyUser,
    hyToken: parsed.hyToken,
    agentId: parsed.agentId,
    webVersion: parsed.webVersion,
    commitTag: parsed.commitTag,
    baseUrl: typeof psd.baseUrl === "string" && psd.baseUrl.trim() ? psd.baseUrl.trim() : "",
  };
}

// ------------------------------------------------------------------- signing

let signerModule = null;
let signerFailed = false;

function loadSignerModule() {
  if (signerModule || signerFailed) return signerModule;
  const candidates = [
    path.join(__dirname, "..", "lib", "yuanbao-qimei", "qimei-standalone.js"),
    path.join(process.cwd(), "open-sse", "lib", "yuanbao-qimei", "qimei-standalone.js"),
  ];
  for (const candidate of candidates) {
    try {
      const req = createRequire(import.meta.url);
      // The moved webpack bundle logs heavily while it boots (console.log of
      // canvas objects). Silence it for the duration of the load so the
      // gateway log stays readable.
      const savedLog = console.log;
      const savedWarn = console.warn;
      console.log = () => {};
      console.warn = () => {};
      try {
        signerModule = req(candidate);
      } finally {
        console.log = savedLog;
        console.warn = savedWarn;
      }
      if (signerModule && typeof signerModule.createSigner === "function") return signerModule;
      signerModule = null;
    } catch {
      /* try the next candidate */
    }
  }
  signerFailed = true;
  return null;
}

/** QIMEI signature headers, or null when the signer is unavailable. */
export function signYuanbaoRequest() {
  const mod = loadSignerModule();
  if (!mod) return null;
  try {
    const signer = mod.createSigner();
    const h38 = signer.getH38();
    const signed = signer.sign();
    return {
      "x-uskey": signed["X-Uskey"],
      "x-bus-params-md5": signed["X-Bus-Params-Md5"],
      "x-timestamp": signed["X-Timestamp"],
      "x-hy92": h38,
      "x-hy93": signer.getDeviceId() || h38,
    };
  } catch {
    return null;
  }
}

// --------------------------------------------------------------- model config

// Registry id -> upstream chatModelId plus the sub-model envelope the web
// client sends. The measured catalogue (POST /api/agent/model/list) is:
//   hunyuan_gpt_175B_0404  Hy4        (sub: hunyuan_t1 深度思考)
//   deep_seek_v3           DeepSeek   (sub: deep_seek  深度思考)
export const YUANBAO_MODEL_MAP = {
  hunyuan: { chatModelId: "hunyuan_gpt_175B_0404", modelId: "hunyuan_gpt_175B_0404", subModelId: "" },
  "hunyuan-t1": { chatModelId: "hunyuan_t1", modelId: "hunyuan_gpt_175B_0404", subModelId: "", agentMode: true },
  "deepseek-v3": { chatModelId: "deep_seek_v3", modelId: "deep_seek_v3", subModelId: "" },
  "deepseek-r1": { chatModelId: "deep_seek", modelId: "deep_seek_v3", subModelId: "deep_seek" },
  hunyuan_gpt_175B_0404: { chatModelId: "hunyuan_gpt_175B_0404", modelId: "hunyuan_gpt_175B_0404", subModelId: "" },
  hunyuan_t1: { chatModelId: "hunyuan_t1", modelId: "hunyuan_gpt_175B_0404", subModelId: "", agentMode: true },
  deep_seek_v3: { chatModelId: "deep_seek_v3", modelId: "deep_seek_v3", subModelId: "" },
  deep_seek: { chatModelId: "deep_seek", modelId: "deep_seek_v3", subModelId: "deep_seek" },
  "deepseek-v3.1": { chatModelId: "deep_seek_v3", modelId: "deep_seek_v3", subModelId: "" },
};

export function resolveYuanbaoModel(model, bodyObj = {}) {
  const raw = String(model || bodyObj.model || "hunyuan").trim();
  const lower = raw.toLowerCase();
  const search =
    lower.endsWith("-search") ||
    bodyObj?.search_enabled === true ||
    bodyObj?.search === true ||
    bodyObj?.web_search === true;
  const base = lower.endsWith("-search") ? raw.slice(0, -"-search".length) : raw;
  const entry = YUANBAO_MODEL_MAP[base] || YUANBAO_MODEL_MAP[base.toLowerCase()];
  if (entry) return { ...entry, search, display: raw };
  // passthrough: a raw chatModelId straight from the live catalogue
  return { chatModelId: base, modelId: base, subModelId: "", search, display: raw };
}

// ------------------------------------------------------------ prompt assembly

export function extractYuanbaoMessageText(content) {
  if (Array.isArray(content)) {
    return content
      .filter((c) => c && (c.type === "text" || typeof c.text === "string"))
      .map((c) => String(c.text || ""))
      .join("\n");
  }
  return typeof content === "string" ? content : content == null ? "" : String(content);
}

/**
 * Flatten an OpenAI transcript into the single `prompt` string the web chat
 * accepts. System/developer turns go first, then the conversation in order.
 */
export function messagesToYuanbaoPrompt(messages, historyWindow = 0) {
  const list = Array.isArray(messages) ? messages : [];
  const systemParts = [];
  const turns = [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const text = extractYuanbaoMessageText(m.content).trim();
    if (m.role === "system" || m.role === "developer") {
      if (text) systemParts.push(text);
      continue;
    }
    if (m.role === "user" || m.role === "assistant" || m.role === "tool") {
      if (!text) continue;
      turns.push({ role: m.role, text, name: m.name || "tool" });
    }
  }

  let recent = turns;
  const window = historyWindow > 0 ? historyWindow : 0;
  if (window > 0 && turns.length > window) {
    let start = turns.length - window;
    while (start > 0 && turns[start].role === "tool") start -= 1;
    recent = turns.slice(start);
  }

  const parts = [];
  if (systemParts.length > 0) parts.push(systemParts.join("\n\n"));
  if (recent.length > 0) {
    const transcript = recent
      .map((t) => {
        if (t.role === "assistant") return `Assistant: ${t.text}`;
        if (t.role === "tool") return `Tool Result (${t.name}):\n${t.text}`;
        return `User: ${t.text}`;
      })
      .join("\n\n");
    parts.push(transcript);
  }
  return parts.join("\n\n").trim();
}

/** Conservative token estimate: CJK ~0.55 tok/char, ASCII ~4 chars/token. */
export function estimateYuanbaoWebTokens(text) {
  if (!text) return 0;
  const s = String(text);
  const cjk = (s.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) || []).length;
  const rest = s.length - cjk;
  return Math.ceil(cjk * 0.55 + rest / 4);
}

// ------------------------------------------------------------- SSE consumption

/**
 * Walk the SSE stream and call `onEvent(kind, payload)` for every useful frame:
 *   kind "content"   -> text delta (already stripped of rich-text markers)
 *   kind "reasoning" -> thinking delta
 *   kind "citations" -> [{title,url}]
 *   kind "usage"     -> {prompt, completion, total}
 *   kind "meta"      -> the meta frame (requireLogin, stopReason, messageId)
 */
export function cleanYuanbaoRichText(text) {
  return String(text ?? "")
    .replace(/\[\]\(@[a-z_]+=\d+\)/g, "")
    .replace(/\[citation:(\d+)\]/g, "[$1]");
}

export async function consumeYuanbaoSSE(stream, onEvent = () => {}, signal = null) {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buffer = "";
  let text = "";
  let thinking = "";
  const citations = [];
  let usage = null;
  let meta = null;
  let errorFrame = null;
  let done = false;

  const handleLine = (line) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === "[DONE]") {
      done = true;
      return;
    }
    let ev;
    try {
      ev = JSON.parse(payload);
    } catch {
      return;
    }
    if (!ev || typeof ev !== "object") return;

    if (ev.error && typeof ev.error === "object") {
      errorFrame = {
        code: String(ev.error.code ?? ""),
        message: String(ev.error.message ?? "Yuanbao rejected the request"),
      };
      return;
    }
    if (typeof ev.code === "number" && ev.code !== 0 && ev.msg) {
      errorFrame = { code: String(ev.code), message: String(ev.msg) };
      return;
    }

    switch (ev.type) {
      case "text": {
        const piece = cleanYuanbaoRichText(ev.msg || "");
        if (piece) {
          text += piece;
          onEvent("content", piece);
        }
        break;
      }
      case "think": {
        const piece = String(ev.content || ev.msg || "");
        if (piece) {
          thinking += piece;
          onEvent("reasoning", piece);
        }
        break;
      }
      case "searchGuid": {
        if (Array.isArray(ev.docs)) {
          for (const d of ev.docs) {
            if (d && d.url) citations.push({ title: d.title || d.url, url: d.url });
          }
        }
        break;
      }
      case "meta": {
        meta = ev;
        if (ev.tokenUsageInfo) {
          usage = {
            prompt: Number(ev.tokenUsageInfo.promptTokens) || 0,
            completion: Number(ev.tokenUsageInfo.completionTokens) || 0,
            total: Number(ev.tokenUsageInfo.totalTokens) || 0,
          };
        }
        onEvent("meta", ev);
        break;
      }
      case "deepSearchAgent": {
        if (Array.isArray(ev.contents)) {
          for (const c of ev.contents) {
            if (!c) continue;
            if (c.type === "think" && c.text) {
              thinking += c.text;
              onEvent("reasoning", c.text);
            } else if (c.type === "text" && c.text) {
              const piece = cleanYuanbaoRichText(c.text);
              text += piece;
              onEvent("content", piece);
            }
          }
        }
        break;
      }
      case "dividerLine":
      case "outline":
      case "relevantEntities":
      case "components":
      case "step":
      case "replace":
        // Structural frames: not part of the answer text.
        break;
      default:
        break;
    }
  };

  try {
    while (true) {
      const { done: streamDone, value } = await reader.read();
      if (streamDone) break;
      if (signal?.aborted) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        handleLine(line);
        if (done) break;
      }
      if (done) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* stream already closed */
    }
  }

  return { text, thinking, citations, usage, meta, errorFrame };
}

// ---------------------------------------------------------------- HTTP helpers

function errorResult(status, message, body, url = "", code = null) {
  return {
    response: new Response(
      JSON.stringify({ error: { message, type: "upstream_error", ...(code ? { code } : {}) } }),
      { status, headers: { "Content-Type": "application/json" } }
    ),
    url,
    headers: {},
    transformedBody: body,
  };
}

function conversationKeyOf(bodyObj) {
  const messages = Array.isArray(bodyObj?.messages) ? bodyObj.messages : [];
  for (const m of messages) {
    if (m?.role !== "user") continue;
    const text = extractYuanbaoMessageText(m.content).trim();
    if (!text) continue;
    return crypto.createHash("sha256").update(text).digest("hex").slice(0, 24);
  }
  return "default";
}

// ------------------------------------------------------------------- executor

export class YuanbaoWebExecutor extends BaseExecutor {
  constructor() {
    super("yuanbao-web", { baseUrl: YUANBAO_BASE });
  }

  buildHeaders(creds, { signed = true } = {}) {
    const cookie = `hy_source=web; hy_user=${creds.hyUser}; hy_token=${creds.hyToken}`;
    const headers = {
      Cookie: cookie,
      "Content-Type": "application/json",
      "User-Agent": CLIENT_UA,
      Origin: baseOf(creds),
      Referer: `${baseOf(creds)}/chat/${creds.agentId}`,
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
      "Accept-Language": "zh-CN,zh;q=0.9",
    };
    if (signed) {
      const sig = signYuanbaoRequest();
      if (sig) Object.assign(headers, sig);
    }
    return headers;
  }

  async createConversation(creds, signal, proxyOptions) {
    const resp = await proxyAwareFetch(
      CREATE_URL(creds),
      {
        method: "POST",
        headers: this.buildHeaders(creds, { signed: true }),
        body: JSON.stringify({ agentId: creds.agentId }),
        signal: signal ?? undefined,
      },
      proxyOptions
    );
    const json = await resp.json().catch(() => null);
    if (!resp.ok || !json?.id) {
      const code = json?.error?.code ?? json?.code ?? "";
      const message = json?.error?.message ?? json?.msg ?? `conversation create failed (HTTP ${resp.status})`;
      const err = new Error(`yuanbao create: ${code} ${message}`);
      err.upstreamStatus = resp.status;
      err.upstreamCode = String(code);
      throw err;
    }
    return json.id;
  }

  async clearConversation(cid, creds, proxyOptions) {
    try {
      await proxyAwareFetch(
        CLEAR_URL(creds),
        {
          method: "POST",
          headers: this.buildHeaders(creds, { signed: true }),
          body: JSON.stringify({ conversationIds: [cid], uiOptions: { noToast: true } }),
        },
        proxyOptions
      );
    } catch {
      /* best-effort cleanup */
    }
  }

  buildChatBody({ cid, creds, prompt, modelCfg }) {
    const internetSearch = modelCfg.search ? "openInternetSearch" : "autoInternetSearch";
    const chatModelExtInfo = {
      modelId: modelCfg.agentMode ? "hunyuan_gpt_175B_0404" : modelCfg.modelId,
      ...(modelCfg.agentMode
        ? { agentModeModelSetting: { modelId: modelCfg.chatModelId } }
        : { subModelId: modelCfg.subModelId || "" }),
      supportFunctions: { internetSearch: modelCfg.search ? "openInternetSearch" : "" },
      internetSearch,
    };
    return {
      model: "gpt_175B_0404",
      prompt,
      plugin: "",
      displayPrompt: prompt.length > 2000 ? `${prompt.slice(0, 2000)}…` : prompt,
      displayPromptType: 1,
      options: {
        imageIntention: { needIntentionModel: true, backendUpdateFlag: 2, intentionStatus: true },
      },
      multimedia: [],
      agentId: creds.agentId,
      projectId: "",
      isTemporary: false,
      docOpenid: "",
      applicationIdList: [],
      chatModelExtInfo: JSON.stringify(chatModelExtInfo),
      supportHint: 1,
      version: "v2",
      chatModelId: modelCfg.chatModelId,
      supportFunctions: ["openAutoSearchSwitch", internetSearch],
      extReportParams: null,
      isAtomInput: false,
      conversationId: cid,
      offsetOfHour: 8,
      offsetOfMinute: 0,
    };
  }

  async postChat({ cid, creds, prompt, modelCfg, signal, proxyOptions, log }) {
    const headers = {
      ...this.buildHeaders(creds, { signed: true }),
      Accept: "text/event-stream",
      "X-Input-Type": "text",
      "X-Event-Input-Type": "11",
      "X-Traceparent": crypto.randomUUID().replaceAll("-", ""),
    };
    const body = this.buildChatBody({ cid, creds, prompt, modelCfg });
    const resp = await proxyAwareFetch(
      CHAT_URL(cid, creds),
      { method: "POST", headers, body: JSON.stringify(body), signal: signal ?? undefined },
      proxyOptions
    );
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* plain text */
      }
      const code = parsed?.error?.code ?? "";
      const message = parsed?.error?.message ?? text.slice(0, 300);
      const err = new Error(`yuanbao chat: ${code} ${message}`);
      err.upstreamStatus = resp.status;
      err.upstreamCode = String(code);
      throw err;
    }
    log?.info?.("YUANBAO-WEB", `POST ${CHAT_URL(cid, creds)} · prompt ${prompt.length} chars · model ${modelCfg.chatModelId}`);
    return { resp, body };
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null }) {
    const bodyObj = body || {};
    const messages = Array.isArray(bodyObj.messages) ? bodyObj.messages : [];
    const rawCreds = credentials || {};
    const creds = extractYuanbaoCredentials(
      rawCreds.apiKey ?? rawCreds.token ?? rawCreds.accessToken,
      rawCreds.providerSpecificData || {}
    );

    if (!creds.hyToken || !creds.hyUser) {
      return errorResult(
        400,
        "Invalid credentials: paste the yuanbao.tencent.com cookie pair (hy_user=...; hy_token=...) from DevTools -> Application -> Cookies",
        body
      );
    }

    const modelCfg = resolveYuanbaoModel(model, bodyObj);
    const toolChoice = resolveToolChoice(bodyObj);
    const toolMode = hasTools(bodyObj) && toolChoice !== "none";
    const toolPrompt = toolMode ? buildToolSystemPrompt(bodyObj.tools, { toolChoice }) : "";

    // chatCore injects the shared web-cookie tool contract for every
    // category webCookie provider; drop that copy so the prompt carries exactly
    // one contract, then flatten the history in place (assistant tool_calls and
    // tool results stay where they happened).
    const baseMessages = stripInjectedToolContract(messages);
    let transcript = toolMode ? buildToolTranscript(baseMessages) : baseMessages;

    let activeContract = toolPrompt;
    const buildPrompt = (contract, turns) =>
      messagesToYuanbaoPrompt(
        [...(contract ? [{ role: "system", content: contract }] : []), ...turns],
        0
      );

    let prompt = buildPrompt(activeContract, transcript);
    let promptTokens = estimateYuanbaoWebTokens(prompt);

    // Fit to the input budget: compact the contract, then drop oldest turns,
    // then truncate the largest bodies. A web chat rejects an oversized prompt
    // outright, so trimming is the difference between an answer and an error.
    if (promptTokens > YUANBAO_WEB_TOKEN_BUDGET) {
      const before = promptTokens;
      if (toolMode) {
        for (const detail of ["compact", "minimal"]) {
          const compact = buildToolSystemPrompt(bodyObj.tools, { toolChoice, detail });
          if (!compact) break;
          const candidate = buildPrompt(compact, transcript);
          const tokens = estimateYuanbaoWebTokens(candidate);
          if (tokens < promptTokens) {
            activeContract = compact;
            prompt = candidate;
            promptTokens = tokens;
          }
          if (promptTokens <= YUANBAO_WEB_TOKEN_BUDGET) break;
        }
      }
      while (promptTokens > YUANBAO_WEB_TOKEN_BUDGET && transcript.length > 1) {
        transcript = transcript.slice(1);
        while (transcript.length > 1 && transcript[0].role === "tool") transcript = transcript.slice(1);
        prompt = buildPrompt(activeContract, transcript);
        promptTokens = estimateYuanbaoWebTokens(prompt);
      }
      log?.info?.(
        "YUANBAO-WEB",
        `prompt fitted: ${before} -> ${promptTokens} est tokens (budget ${YUANBAO_WEB_TOKEN_BUDGET})`
      );
    }

    let cid = null;
    let reqBody = null;
    let reqHeaders = {};
    try {
      cid = await this.createConversation(creds, signal, proxyOptions);
      const posted = await this.postChat({ cid, creds, prompt, modelCfg, signal, proxyOptions, log });
      reqBody = posted.body;
      reqHeaders = this.buildHeaders(creds, { signed: false });

      const clientModel = typeof model === "string" && model.trim() ? model.trim() : "yuanbao-web";
      const id = `chatcmpl-ybw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const created = Math.floor(Date.now() / 1000);

      if (stream !== false) {
        const encoder = new TextEncoder();
        let roleEmitted = false;
        const self = this;
        const outStream = new ReadableStream({
          async start(controller) {
            const emit = (obj) => {
              try {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
              } catch {
                /* client gone */
              }
            };
            const chunk = (delta, finish) =>
              emit({
                id,
                object: "chat.completion.chunk",
                created,
                model: clientModel,
                choices: [{ index: 0, delta, finish_reason: finish ?? null }],
              });
            const ensureRole = () => {
              if (!roleEmitted) {
                roleEmitted = true;
                chunk({ role: "assistant", content: "" });
              }
            };
            const close = () => {
              try {
                controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                controller.close();
              } catch {
                /* already closed */
              }
            };

            try {
              if (toolMode) {
                // Tool mode buffers the answer (a call can only be classified
                // once complete) while thinking still streams live.
                let thinkingAcc = "";
                let emittedThinking = 0;
                const consumed = await consumeYuanbaoSSE(
                  posted.resp.body,
                  (kind, payload) => {
                    if (kind === "reasoning") {
                      thinkingAcc += payload;
                      const clean = scrubThinkingText(thinkingAcc, bodyObj.tools);
                      if (clean.length > emittedThinking) {
                        ensureRole();
                        chunk({ reasoning_content: clean.slice(emittedThinking) });
                        emittedThinking = clean.length;
                      }
                    }
                  },
                  signal
                );

                if (consumed.errorFrame) {
                  ensureRole();
                  emit({
                    error: {
                      message: `Yuanbao: ${consumed.errorFrame.message}`,
                      type: "upstream_error",
                      code: consumed.errorFrame.code || "upstream_error",
                    },
                  });
                  close();
                  return;
                }
                if (consumed.meta?.requireLogin) {
                  ensureRole();
                  emit({
                    error: {
                      message: "Yuanbao anonymous session cannot chat; log in and re-copy hy_user/hy_token",
                      type: "authentication_error",
                      code: "yuanbao_login_required",
                    },
                  });
                  close();
                  return;
                }

                let parsed = parseToolCallReply(consumed.text, bodyObj.tools);
                if (
                  parsed.calls.length === 0 &&
                  looksLikeUnexecutedIntent(consumed.text) &&
                  !signal?.aborted
                ) {
                  // Announced-intent retry on the same conversation: the model
                  // said it would call a tool and stopped.
                  try {
                    const nudged = await this.postChat({
                      cid,
                      creds,
                      prompt: UNEXECUTED_INTENT_NUDGE,
                      modelCfg,
                      signal,
                      proxyOptions,
                      log,
                    });
                    const retried = await consumeYuanbaoSSE(nudged.resp.body, () => {}, signal);
                    const retriedParsed = parseToolCallReply(retried.text, bodyObj.tools);
                    if (retriedParsed.calls.length > 0) {
                      consumed.text = retried.text;
                      parsed = retriedParsed;
                    }
                  } catch (err) {
                    log?.warn?.("YUANBAO-WEB", `intent retry failed: ${err?.message || err}`);
                  }
                }

                const messageText = parsed.content || "";
                if (parsed.calls.length > 0) {
                  ensureRole();
                  if (messageText) chunk({ content: messageText });
                  emitToolCallChunks(chunk, ensureRole, parsed.calls);
                  close();
                  return;
                }
                ensureRole();
                if (messageText) chunk({ content: messageText });
                chunk({}, "stop");
                close();
                return;
              }

              // Plain streaming path: forward content and thinking deltas live.
              const consumed = await consumeYuanbaoSSE(
                posted.resp.body,
                (kind, payload) => {
                  if (kind === "content") {
                    ensureRole();
                    chunk({ content: payload });
                  } else if (kind === "reasoning") {
                    ensureRole();
                    chunk({ reasoning_content: payload });
                  }
                },
                signal
              );
              if (consumed.errorFrame) {
                ensureRole();
                emit({
                  error: {
                    message: `Yuanbao: ${consumed.errorFrame.message}`,
                    type: "upstream_error",
                    code: consumed.errorFrame.code || "upstream_error",
                  },
                });
                close();
                return;
              }
              if (consumed.meta?.requireLogin) {
                ensureRole();
                emit({
                  error: {
                    message: "Yuanbao anonymous session cannot chat; log in and re-copy hy_user/hy_token",
                    type: "authentication_error",
                    code: "yuanbao_login_required",
                  },
                });
                close();
                return;
              }
              if (consumed.citations.length > 0) {
                ensureRole();
                const links = consumed.citations
                  .slice(0, 8)
                  .map((c, i) => `${i + 1}. [${c.title}](${c.url})`)
                  .join("\n");
                chunk({ content: `\n\n${links}` });
              }
              ensureRole();
              chunk({}, "stop");
              close();
            } catch (err) {
              log?.error?.("YUANBAO-WEB", `stream failed: ${err?.message || err}`);
              try {
                ensureRole();
                emit({
                  error: {
                    message: `Yuanbao error: ${err?.message || String(err)}`,
                    type: "upstream_error",
                    code: "yuanbao_stream_error",
                  },
                });
                close();
              } catch {
                /* ignore */
              }
            } finally {
              self.clearConversation(cid, creds, proxyOptions).catch(() => {});
            }
          },
        });
        return {
          response: new Response(outStream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
          }),
          url: CHAT_URL(cid, creds),
          headers: reqHeaders,
          transformedBody: reqBody,
        };
      }

      // Non-streaming.
      const consumed = await consumeYuanbaoSSE(posted.resp.body, () => {}, signal);
      if (consumed.errorFrame) {
        return errorResult(
          502,
          `Yuanbao error ${consumed.errorFrame.code}: ${consumed.errorFrame.message}`,
          reqBody,
          CHAT_URL(cid, creds),
          consumed.errorFrame.code
        );
      }
      if (consumed.meta?.requireLogin) {
        return errorResult(
          403,
          "Yuanbao anonymous session cannot chat; log in and re-copy hy_user/hy_token",
          reqBody,
          CHAT_URL(cid, creds),
          "yuanbao_login_required"
        );
      }

      let parsed = toolMode ? parseToolCallReply(consumed.text, bodyObj.tools) : { content: consumed.text, calls: [] };
      if (
        toolMode &&
        parsed.calls.length === 0 &&
        looksLikeUnexecutedIntent(consumed.text) &&
        !signal?.aborted
      ) {
        try {
          const nudged = await this.postChat({
            cid,
            creds,
            prompt: UNEXECUTED_INTENT_NUDGE,
            modelCfg,
            signal,
            proxyOptions,
            log,
          });
          const retried = await consumeYuanbaoSSE(nudged.resp.body, () => {}, signal);
          const retriedParsed = parseToolCallReply(retried.text, bodyObj.tools);
          if (retriedParsed.calls.length > 0) {
            consumed.text = retried.text;
            parsed = retriedParsed;
          }
        } catch (err) {
          log?.warn?.("YUANBAO-WEB", `intent retry failed: ${err?.message || err}`);
        }
      }

      const usage = consumed.usage || { prompt: 0, completion: 0, total: 0 };
      if (parsed.calls.length > 0) {
        const response = buildToolCallResponse({
          id,
          model: clientModel,
          messageText: parsed.content || null,
          calls: parsed.calls,
          reasoningContent: consumed.thinking || undefined,
        });
        response.usage = {
          prompt_tokens: usage.prompt || 0,
          completion_tokens: usage.completion || 0,
          total_tokens: usage.total || 0,
        };
        return {
          response: new Response(JSON.stringify(response), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
          url: CHAT_URL(cid, creds),
          headers: reqHeaders,
          transformedBody: reqBody,
        };
      }

      const message = { role: "assistant", content: parsed.content ?? consumed.text };
      if (consumed.thinking) message.reasoning_content = consumed.thinking;
      if (consumed.citations.length > 0) {
        message.content +=
          "\n\n" +
          consumed.citations
            .slice(0, 8)
            .map((c, i) => `${i + 1}. [${c.title}](${c.url})`)
            .join("\n");
      }
      return {
        response: new Response(
          JSON.stringify({
            id,
            object: "chat.completion",
            created,
            model: clientModel,
            choices: [{ index: 0, message, finish_reason: "stop" }],
            usage: {
              prompt_tokens: usage.prompt || 0,
              completion_tokens: usage.completion || 0,
              total_tokens: usage.total || 0,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
        url: CHAT_URL(cid, creds),
        headers: reqHeaders,
        transformedBody: reqBody,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = err?.upstreamStatus === 401 || err?.upstreamCode === "23000" ? 401 : 502;
      log?.error?.("YUANBAO-WEB", `Execute failed: ${msg}`);
      if (err?.name === "AbortError" || signal?.aborted) {
        return errorResult(499, "Request cancelled", body);
      }
      const hint =
        status === 401
          ? " (hy_token expired or invalid — re-copy hy_user and hy_token from yuanbao.tencent.com DevTools -> Application -> Cookies)"
          : "";
      return errorResult(status, `Yuanbao error: ${msg}${hint}`, body, cid ? CHAT_URL(cid, creds) : CREATE_URL(creds));
    } finally {
      if (cid && stream === false) this.clearConversation(cid, creds, proxyOptions).catch(() => {});
    }
  }
}

/**
 * Live catalogue (kept as a thin alias so callers/tests can import it from the
 * executor): POST /api/agent/model/list -> [{ id, name, description }].
 */
export async function fetchYuanbaoModelList(creds, { signal = null, proxyOptions = null } = {}) {
  return resolveYuanbaoModels(
    {
      apiKey: `hy_user=${creds.hyUser}; hy_token=${creds.hyToken}`,
      providerSpecificData: {
        agentId: creds.agentId,
        webVersion: creds.webVersion,
        commitTag: creds.commitTag,
      },
    },
    { signal }
  );
}
