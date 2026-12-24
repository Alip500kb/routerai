import crypto from "node:crypto";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { solveDeepSeekPowAsync } from "../lib/deepseek-pow-worker.js";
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
import {
  rewriteVisionMessages,
  imageRefsOf,
  loadImageBytes,
  extensionForMime,
  VisionFileCache,
  VISION_MAX_IMAGES,
  VISION_MAX_TOTAL_BYTES,
} from "./deepseekWebVision.js";
import { parseDataUri, fetchImageAsBase64 } from "../translator/concerns/image.js";

export { probeDeepSeekAccount, DeepSeekPatchReader } from "./deepseekWebProtocol.js";

const DEEPSEEK_WEB_BASE = "https://chat.deepseek.com";
const DEEPSEEK_API_BASE = `${DEEPSEEK_WEB_BASE}/api`;
const COMPLETION_URL = `${DEEPSEEK_API_BASE}/v0/chat/completion`;

// A reply that only announces the call ("Let me call delegate_task now.") ends
// the agent turn with no action. One continuation on the same thread asks for
// the call itself; the wording names the protocol so the model does not fall
// back to prose again.
const UNEXECUTED_INTENT_NUDGE =
  "You wrote that you would use a tool but did not emit a tool call. " +
  "Emit the tool call NOW as a <tool>{\"name\": \"<tool_name>\", \"arguments\": { ... }}</tool> block " +
  "(or the DSML invoke form) and nothing else. Do not explain.";

// Header set the real chat.deepseek.com web client sends. Keep this identical to
// the browser: a locale typo (en-US vs en_US) or a missing x-app-version is a
// fingerprint the anti-abuse layer can key on, and it costs nothing to match.
const CLIENT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const FAKE_HEADERS = {
  Accept: "*/*",
  "Accept-Encoding": "gzip, deflate, br, zstd",
  "Accept-Language": "en-US,en;q=0.9",
  Origin: DEEPSEEK_WEB_BASE,
  Referer: `${DEEPSEEK_WEB_BASE}/`,
  "User-Agent": CLIENT_UA,
  "X-Client-Bundle-Id": "com.deepseek.chat",
  "X-Client-Locale": "en_US",
  "X-Client-Platform": "web",
  "X-Client-Version": "2.0.0",
  "X-App-Version": "2.0.0",
  "X-Client-Timezone-Offset": String(new Date().getTimezoneOffset() * -60),
  "sec-ch-ua": '"Not(A:Brand";v="99", "Google Chrome";v="149", "Chromium";v="149"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"macOS"',
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-origin",
};

const tokenCache = new Map();
// One chat_session per conversation (not per account): DeepSeek keeps the
// thread history server-side and binds it to the session, so two different
// conversations sharing a session id would read each other's turns. Keyed by
// "<userToken>:<conversationKey>"; `parentMessageId` is the last assistant
// message id, which is what makes the next turn a real continuation instead of
// a fresh thread inside the same session.
const sessionCache = new Map();
// digest+account -> DeepSeek file id. A file id is bound to the DeepSeek account
// (access token), so the key carries the token.
const visionFileCache = new VisionFileCache();
const CACHE_MAX_SIZE = 200;
const SESSION_TTL_MS = 45 * 60 * 1000;

function evictOldest(cache) {
  if (cache.size >= CACHE_MAX_SIZE) {
    const first = cache.keys().next().value;
    if (first) cache.delete(first);
  }
}

function pruneExpiredSessions(now = Date.now()) {
  for (const [key, entry] of sessionCache) {
    if (now - entry.lastUsedAt > SESSION_TTL_MS) sessionCache.delete(key);
  }
}

function sessionCacheKey(userToken, conversationKey) {
  return `${userToken}:${conversationKey || "default"}`;
}

function transcriptHash(turn) {
  const text = extractMessageText(turn?.content);
  return crypto.createHash("sha256").update(`${turn?.role || ""}:${text}`).digest("hex").slice(0, 16);
}

function transcriptHashes(messages) {
  return (messages || []).map(transcriptHash);
}

// Longest common prefix length between two hash arrays.
function commonPrefixLength(a, b) {
  let i = 0;
  const n = Math.min(a.length, b.length);
  while (i < n && a[i] === b[i]) i += 1;
  return i;
}

/**
 * Stable per-conversation key derived from the request itself, so the caller
 * does not have to send anything: the first system+user turn is hashed. Same
 * thread => same key => same DeepSeek chat_session and parent_message_id.
 */
export function deriveConversationKey(bodyObj) {
  // An explicit thread id from the caller wins. providerSessionId is NOT used:
  // chatCore derives it from accumulated assistant text, so it changes as the
  // conversation grows and would give every turn a different key.
  const hint = bodyObj?.session_id || bodyObj?.conversation_id || bodyObj?.prompt_cache_key;
  if (typeof hint === "string" && hint.trim()) return `sid:${hint.trim()}`;
  const rawMsgs = Array.isArray(bodyObj?.messages) ? bodyObj.messages : [];
  // chatCore appends the tool reminder to whichever user turn is LAST, so the
  // first user message changes text as the conversation grows. Strip the
  // injected contract first or the key would drift and every turn would look
  // like a new conversation.
  const msgs = stripInjectedToolContract(rawMsgs);
  // The first user message identifies the thread. The system prompt is left out
  // on purpose: it can carry per-request text (time, tool list) and a key that
  // drifts per turn would never hit the cache. A drifting transcript is caught
  // separately by the hash-prefix check, which falls back to a full send.
  for (const m of msgs) {
    if (String(m?.role || "") !== "user") continue;
    const text = extractMessageText(m?.content).trim();
    // An image-only first message still identifies its thread: fold the image
    // fingerprints in so two picture threads do not share the "default" bucket.
    const refs = imageRefsOf(m?.content);
    if (!text && refs.length === 0) continue;
    const seed = refs.length > 0 ? `${text}\nimg:${refs.join(",")}` : text;
    return `h:${crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24)}`;
  }
  return "default";
}

export function extractUserToken(raw) {
  if (!raw) return null;
  let str = String(raw).trim();
  try {
    const parsed = JSON.parse(str);
    if (typeof parsed?.value === "string") return parsed.value.trim();
  } catch {}
  if (str.includes("userToken=")) {
    const m = str.match(/userToken=([^;]+)/);
    if (m) str = m[1].trim();
  }
  if (str.startsWith("Bearer ")) str = str.slice(7).trim();
  str = str.replace(/^["']|["']$/g, "").trim();
  return str || null;
}

function errorResponse(status, message, dsCode) {
  return new Response(
    JSON.stringify({
      error: { message, type: "upstream_error", code: dsCode ?? `HTTP_${status}` },
    }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

function isThinkingModel(model) {
  const m = String(model || "").toLowerCase();
  return m.includes("think") || m.includes("r1") || m.includes("reason");
}

function isSearchModel(model) {
  const m = String(model || "").toLowerCase();
  return m.includes("search") || m.includes("fold");
}

/**
 * Classify the SSE `event: hint` error text DeepSeek sends instead of content.
 * The frame shape is identical for every cause, so the message is the only
 * signal: a too-long prompt is a 400 the client must see, "Messages too
 * frequent" is a 429 the gateway should rotate/retry on.
 */
export function classifyHintError(message) {
  const text = String(message || "").toLowerCase();
  if (/too long|too many tokens|exceed|length/.test(text)) {
    return { code: "input_exceeds_limit", status: 400, type: "invalid_request_error" };
  }
  if (/too frequent|rate|slow down|busy|try again later/.test(text)) {
    return { code: "rate_limit_exceeded", status: 429, type: "rate_limit_error" };
  }
  return { code: "upstream_error", status: 502, type: "upstream_error" };
}

function cleanDeepSeekToken(text) {
  let cleaned = String(text || "").replace(/FINISHED/g, "").replace(/^(SEARCH|WEB_SEARCH|SEARCHING)\s*/i, "");
  const FW = "[｜|]+";
  // 1. Wrapper block: <｜｜DSML｜｜ calls> ... </｜｜DSML｜｜ calls> (or tool_calls)
  const callsRe = new RegExp(`<${FW}DSML${FW}\\s+(?:calls|tool_calls)>[\\s\\S]*?<\\/${FW}DSML${FW}\\s+(?:calls|tool_calls)>`, "gi");
  // 2. Named tag block: <｜DSML｜:toolName> ... </｜DSML｜:toolName>
  const namedRe = new RegExp(`<${FW}DSML${FW}:\\w+[^>]*>[\\s\\S]*?<\\/${FW}DSML${FW}:\\w+[^>]*>`, "gi");
  // 3. An invoke block (complete, or truncated to the end of the reply). This
  //    used to fall through to rule 4, which stripped the TAGS and left the
  //    parameter VALUES in the visible answer.
  const invokeRe = new RegExp(`<${FW}DSML${FW}\\s+invoke[^>]*>[\\s\\S]*?(?:<\\/${FW}DSML${FW}\\s+invoke>|$)`, "gi");
  const paramRe = new RegExp(`<${FW}DSML${FW}\\s+parameter[^>]*>[\\s\\S]*?(?:<\\/${FW}DSML${FW}\\s+parameter>|$)`, "gi");
  // 4. Stray markup tags & tokens
  const strayRe = new RegExp(`<\\/?${FW}DSML${FW}[^>]*>|<\\/?(?:invoke|parameter)(?:\\s+[^>]*)?>`, "gi");
  const specialDelims = new RegExp(`<${FW}(?:begin of sentence|end of sentence|User|Assistant)${FW}>`, "gi");

  cleaned = cleaned
    .replace(callsRe, "")
    .replace(namedRe, "")
    .replace(invokeRe, "")
    .replace(paramRe, "")
    .replace(strayRe, "")
    .replace(specialDelims, "");
  return cleaned;
}

function formatStreamContent(raw, model) {
  let text = cleanDeepSeekToken(raw);
  if (!isSearchModel(model)) return text;
  if (String(model || "").toLowerCase().includes("search-silent")) {
    return text.replace(/\[citation:(\d+)\]/g, "");
  }
  return text.replace(/\[citation:(\d+)\]/g, "[$1]");
}

function appendSearchCitations(searchResults, model) {
  if (!searchResults || searchResults.length === 0 || String(model || "").toLowerCase().includes("search-silent")) {
    return "";
  }
  return searchResults
    .filter((r) => r.cite_index)
    .sort((a, b) => (a.cite_index || 0) - (b.cite_index || 0))
    .map((r) => `[${r.cite_index}]: [${r.title}](${r.url})`)
    .join("\n");
}

function createFinishOnceGuard(finish) {
  let streamFinished = false;
  return {
    finishOnce: () => {
      if (streamFinished) return;
      streamFinished = true;
      try {
        finish();
      } catch {}
    },
    hasFinished: () => streamFinished,
  };
}

function createFinishedDrainScheduler(finishStream, drainMs = 750) {
  let finishedDrainTimer = null;
  const clearFinishedDrain = () => {
    if (finishedDrainTimer) {
      clearTimeout(finishedDrainTimer);
      finishedDrainTimer = null;
    }
  };
  const scheduleFinishAfterDrain = () => {
    clearFinishedDrain();
    finishedDrainTimer = setTimeout(() => {
      finishedDrainTimer = null;
      finishStream();
    }, drainMs);
  };
  return {
    scheduleFinishAfterDrain,
    clearFinishedDrain,
    isDrainPending: () => finishedDrainTimer !== null,
  };
}

function resolveModelOptions(model, bodyObj) {
  const m = (model || "").toLowerCase();
  const modelType = m.includes("pro") || m.includes("expert") ? "expert" : "default";
  // `reasoning_effort: "none"|"off"|"disabled"` is an explicit opt-out, not a
  // request to think — treat only a real effort level as a thinking trigger.
  const effortRaw = typeof bodyObj?.reasoning_effort === "string" ? bodyObj.reasoning_effort.toLowerCase() : "";
  const effortEnabled =
    !!bodyObj?.reasoning_effort && !["none", "off", "disabled", "0", "false"].includes(effortRaw);
  const thinkingEnabled =
    m.includes("r1") ||
    m.includes("think") ||
    m.includes("reason") ||
    bodyObj?.thinking_enabled === true ||
    bodyObj?.thinking === true ||
    effortEnabled;
  const searchEnabled =
    m.includes("search") ||
    bodyObj?.search_enabled === true ||
    bodyObj?.search === true ||
    bodyObj?.web_search === true;
  return { modelType, thinkingEnabled, searchEnabled };
}

async function solvePow(challenge, signal) {
  const { algorithm, challenge: challengeStr, salt, difficulty, expire_at, signature, target_path } = challenge;
  if (algorithm !== "DeepSeekHashV1") throw new Error(`Unsupported PoW algorithm: ${algorithm}`);
  const prefix = `${salt}_${expire_at}_`;
  const answer = await solveDeepSeekPowAsync(prefix, challengeStr.toLowerCase(), difficulty, signal);
  if (answer < 0) throw new Error("PoW solver failed");
  return Buffer.from(
    JSON.stringify({
      algorithm,
      challenge: challengeStr,
      salt,
      answer,
      signature,
      target_path,
    })
  ).toString("base64");
}

function transformSSE(deepseekStream, model, handlers = {}) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const streamModel = model || "deepseek-web";
  const id = `chatcmpl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const created = Math.floor(Date.now() / 1000);
  let emittedRole = false;
  let currentPath = "";
  let rawThinking = "";
  let emittedThinkingLen = 0;
  let hintError = null;
  const thinkingModel = isThinkingModel(streamModel);
  const searchResults = [];

  return new ReadableStream(
    {
      async start(controller) {
        const reader = deepseekStream.getReader();
        let buffer = "";
        const emitMessageId = typeof handlers.onMessageId === "function" ? handlers.onMessageId : () => {};

        const emit = (obj) => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
        };

        const chunk = (delta, finish) => {
          emit({
            id,
            object: "chat.completion.chunk",
            created,
            model: streamModel,
            choices: [{ index: 0, delta, finish_reason: finish ?? null }],
          });
        };

        const ensureRole = () => {
          if (!emittedRole) {
            emittedRole = true;
            chunk({ role: "assistant", content: "" });
          }
        };

        const { finishOnce: finishStream, hasFinished } = createFinishOnceGuard(() => {
          if (hintError) {
            const kind = classifyHintError(hintError);
            emit({ error: { message: hintError, type: kind.type, code: kind.code } });
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
            return;
          }
          const citations = appendSearchCitations(searchResults, streamModel);
          if (citations) {
            ensureRole();
            chunk({ content: `\n\n${citations}` });
          }
          ensureRole();
          chunk({}, "stop");
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        });

        const { scheduleFinishAfterDrain, clearFinishedDrain, isDrainPending } =
          createFinishedDrainScheduler(finishStream);

        let dsmlFilterState = { buffer: "", inDsml: false, dsmlClosePattern: null };
        const filterDsmlStream = (str) => {
          if (!str) return "";
          dsmlFilterState.buffer += str;

          // Check if we entered a DSML block
          if (!dsmlFilterState.inDsml) {
            const openMatch = dsmlFilterState.buffer.match(/<([｜|]+)DSML\1(?::(\w+)|\s+(\w+))?[^>]*>/i);
            if (openMatch) {
              dsmlFilterState.inDsml = true;
              const openIdx = openMatch.index;
              const subType = openMatch[2] || openMatch[3];
              if (subType === "calls") {
                dsmlFilterState.dsmlClosePattern = /<\/[｜|]+DSML[｜|]+\s+calls\s*>/i;
              } else if (openMatch[2]) {
                dsmlFilterState.dsmlClosePattern = new RegExp(`</[｜|]+DSML[｜|]+:${openMatch[2]}\\s*>`, "i");
              } else {
                dsmlFilterState.dsmlClosePattern = /<\/[｜|]+DSML[｜|]+[^>]*>/i;
              }
              const safePrefix = dsmlFilterState.buffer.slice(0, openIdx);
              dsmlFilterState.buffer = dsmlFilterState.buffer.slice(openIdx);
              return safePrefix;
            }
            // Check if trailing string might be a partial start of <｜DSML｜ or <｜｜DSML｜｜
            const partialMatch = dsmlFilterState.buffer.match(/(<[｜|]{0,2}[D]?[S]?[M]?[L]?[｜|]{0,2}[^<]*)$/i);
            if (partialMatch && partialMatch[1].length < 16) {
              const emitPart = dsmlFilterState.buffer.slice(0, -partialMatch[1].length);
              dsmlFilterState.buffer = partialMatch[1];
              return emitPart;
            }
            const out = dsmlFilterState.buffer;
            dsmlFilterState.buffer = "";
            return out;
          }

          // We are inside DSML: search for closing tag
          const closePattern = dsmlFilterState.dsmlClosePattern || /<\/[｜|]+DSML[｜|]+[^>]*>/i;
          const closeMatch = dsmlFilterState.buffer.match(closePattern);
          if (closeMatch) {
            dsmlFilterState.inDsml = false;
            dsmlFilterState.dsmlClosePattern = null;
            dsmlFilterState.buffer = dsmlFilterState.buffer.slice(closeMatch.index + closeMatch[0].length);
            return filterDsmlStream("");
          }

          // Still buffering inside DSML, suppress output
          return "";
        };

        const sendByPath = (raw) => {
          const filtered = filterDsmlStream(raw);
          if (!filtered) return;
          const text = formatStreamContent(filtered, streamModel);
          if (!text) return;
          ensureRole();
          let path = currentPath;
          if (!path && thinkingModel) path = "thinking";
          else if (!path && isSearchModel(streamModel)) path = "content";
          if (path === "thinking") {
            rawThinking += text;
            const clean = scrubThinkingText(rawThinking, handlers.tools);
            if (clean.length <= emittedThinkingLen) return;
            const delta = clean.slice(emittedThinkingLen);
            emittedThinkingLen = clean.length;
            chunk({ reasoning_content: delta });
          } else {
            chunk({ content: text });
          }
        };

        const applyFragmentType = (frag) => {
          const type = String(frag?.type || "").toUpperCase();
          if (type === "THINK") currentPath = "thinking";
          else if (type === "ANSWER" || type === "RESPONSE") currentPath = "content";
        };

        const handleFragment = (frag, setPathFromType = false) => {
          if (setPathFromType) applyFragmentType(frag);
          if (typeof frag?.content !== "string" || frag.content.length === 0) return;
          if (!setPathFromType) {
            const type = String(frag?.type || "").toUpperCase();
            if (type === "THINK") currentPath = "thinking";
            else if (type === "ANSWER" || type === "RESPONSE") currentPath = "content";
          }
          sendByPath(frag.content);
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";

            for (const line of lines) {
              if (!line.startsWith("data: ") && !line.startsWith("data:")) continue;
              const payload = line.replace(/^data:\s*/, "").trim();

              if (payload === "[DONE]") {
                finishStream();
                return;
              }

              let data;
              try {
                data = JSON.parse(payload);
              } catch {
                continue;
              }

              if (data && (data.type === "error" || (typeof data.finish_reason === "string" && data.p === undefined))) {
                hintError = String(data.content || data.message || "DeepSeek rejected the request");
                continue;
              }

              const p = data?.p;
              const o = data?.o;
              const v = data?.v;

              if (Number.isFinite(Number(data?.response_message_id)) && Number(data?.response_message_id) > 0) {
                emitMessageId(Number(data.response_message_id));
              }
              if (v && typeof v === "object" && v.response && Number(v.response.message_id) > 0) {
                emitMessageId(Number(v.response.message_id));
              }

              if (v && typeof v === "object" && v.response) {
                if (v.response.thinking_enabled === true) currentPath = "thinking";
                else if (v.response.thinking_enabled === false) currentPath = "content";
                const fragments = v.response.fragments;
                if (Array.isArray(fragments)) {
                  for (const frag of fragments) handleFragment(frag, false);
                }
              }

              if (p === "response/fragments") {
                if (Array.isArray(v)) {
                  for (const frag of v) handleFragment(frag, true);
                } else if (v && typeof v === "object") {
                  handleFragment(v, true);
                }
              }

              if (p === "response" && Array.isArray(v)) {
                for (const entry of v) {
                  if (entry?.p === "response" && entry?.v?.thinking_enabled === true) {
                    currentPath = "thinking";
                  }
                }
              }

              if (p === "response/search_status") continue;

              if (p === "response/search_results" && Array.isArray(v)) {
                if (o !== "BATCH") {
                  searchResults.length = 0;
                  searchResults.push(...v);
                } else {
                  for (const op of v) {
                    const match = String(op?.p || "").match(/^(\d+)\/cite_index$/);
                    if (match) {
                      const index = parseInt(match[1], 10);
                      if (searchResults[index]) searchResults[index].cite_index = op.v;
                    }
                  }
                }
                continue;
              }

              if (typeof v === "string") {
                sendByPath(v);
              } else if (Array.isArray(v) && p === "response") {
                for (const entry of v) {
                  if (Array.isArray(entry?.v)) {
                    const joined = entry.v.map((item) => item?.content || "").join("");
                    if (joined) sendByPath(joined);
                  }
                }
              }

              if (p === "response/status" && v === "FINISHED") {
                scheduleFinishAfterDrain();
                continue;
              }

              if (isDrainPending()) {
                scheduleFinishAfterDrain();
              }
            }
          }
        } catch (err) {
          clearFinishedDrain();
          if (!hasFinished()) {
            controller.error(err);
          }
          return;
        }

        finishStream();
      },
      cancel() {},
    },
    { highWaterMark: 16384 }
  );
}

/**
 * Read a DeepSeek SSE stream and accumulate the answer.
 *
 * `handlers.onThinking` fires for every thinking fragment as it arrives, so a
 * caller that has to buffer the final answer (the tool-calling path) can still
 * keep the client's stream alive while the model thinks. `onContent` fires for
 * answer text.
 */
async function consumeDeepSeekSSE(deepseekStream, model, handlers = {}) {
  const decoder = new TextDecoder();
  const reader = deepseekStream.getReader();
  let buffer = "";
  let content = "";
  let reasoningContent = "";
  let rawContent = "";
  let rawThinking = "";
  let emittedThinkingLen = 0;
  let currentPath = "";
  let hintError = null;
  const streamModel = model || "deepseek-web";
  const thinkingModel = isThinkingModel(streamModel);
  const searchResults = [];
  const emitThinking = typeof handlers.onThinking === "function" ? handlers.onThinking : () => {};
  const emitContent = typeof handlers.onContent === "function" ? handlers.onContent : () => {};
  const emitMessageId = typeof handlers.onMessageId === "function" ? handlers.onMessageId : () => {};

  const appendByPath = (raw) => {
    const text = formatStreamContent(raw, streamModel);
    let path = currentPath;
    if (!path && thinkingModel) path = "thinking";
    else if (!path && isSearchModel(streamModel)) path = "content";
    if (path === "thinking") {
      // Reasoning text is scrubbed before it reaches reasoning_content: the
      // model sometimes writes its tool call (or echoes the transcript) inside
      // a THINK fragment, and none of that may leak into the thinking channel.
      rawThinking += text;
      const clean = scrubThinkingText(rawThinking, handlers.tools);
      if (clean.length <= emittedThinkingLen) return;
      const delta = clean.slice(emittedThinkingLen);
      emittedThinkingLen = clean.length;
      reasoningContent = clean;
      emitThinking(delta);
      return;
    }
    // Only answer text feeds `rawContent`: it is what the tool-call parser
    // reads, and a reasoning model that echoes its own thinking as the answer
    // would otherwise ship the thought twice (once as reasoning_content, once
    // inside the parsed content).
    rawContent += raw;
    if (!text) return;
    content += text;
    emitContent(text);
  };

  const applyFragmentType = (frag) => {
    const type = String(frag?.type || "").toUpperCase();
    if (type === "THINK") currentPath = "thinking";
    else if (type === "ANSWER" || type === "RESPONSE") currentPath = "content";
  };

  const handleFragment = (frag, setPathFromType = false) => {
    if (setPathFromType) applyFragmentType(frag);
    if (typeof frag?.content !== "string" || frag.content.length === 0) return;
    if (!setPathFromType) {
      const type = String(frag?.type || "").toUpperCase();
      if (type === "THINK") currentPath = "thinking";
      else if (type === "ANSWER" || type === "RESPONSE") currentPath = "content";
    }
    appendByPath(frag.content);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      if (!line.startsWith("data: ") && !line.startsWith("data:")) continue;
      const payload = line.replace(/^data:\s*/, "").trim();
      try {
        const data = JSON.parse(payload);
        if (data && (data.type === "error" || (typeof data.finish_reason === "string" && data.p === undefined))) {
          hintError = String(data.content || data.message || "DeepSeek rejected the request");
          continue;
        }
        const p = data?.p;
        const v = data?.v;

        if (Number.isFinite(Number(data?.response_message_id)) && Number(data?.response_message_id) > 0) {
          emitMessageId(Number(data.response_message_id));
        }
        if (v && typeof v === "object" && v.response && Number(v.response.message_id) > 0) {
          emitMessageId(Number(v.response.message_id));
        }

        if (v && typeof v === "object" && v.response) {
          if (v.response.thinking_enabled === true) currentPath = "thinking";
          else if (v.response.thinking_enabled === false) currentPath = "content";
          if (Array.isArray(v.response.fragments)) {
            for (const frag of v.response.fragments) handleFragment(frag, false);
          }
        }

        if (p === "response/fragments") {
          if (Array.isArray(v)) {
            for (const frag of v) handleFragment(frag, true);
          } else if (v && typeof v === "object") {
            handleFragment(v, true);
          }
        }

        if (p === "response" && Array.isArray(v)) {
          for (const entry of v) {
            if (entry?.p === "response" && entry?.v?.thinking_enabled === true) {
              currentPath = "thinking";
            }
          }
        }

        if (p === "response/search_status") continue;

        if (p === "response/search_results" && Array.isArray(v)) {
          if (data?.o !== "BATCH") {
            searchResults.length = 0;
            searchResults.push(...v);
          } else {
            for (const op of v) {
              const match = String(op?.p || "").match(/^(\d+)\/cite_index$/);
              if (match) {
                const index = parseInt(match[1], 10);
                if (searchResults[index]) searchResults[index].cite_index = op.v;
              }
            }
          }
          continue;
        }

        if (typeof v === "string") {
          appendByPath(v);
        } else if (Array.isArray(v) && p === "response") {
          for (const entry of v) {
            if (Array.isArray(entry?.v)) {
              const joined = entry.v.map((item) => item?.content || "").join("");
              if (joined) appendByPath(joined);
            }
          }
        }
      } catch {}
    }
  }

  const citations = appendSearchCitations(searchResults, streamModel);
  if (citations) content += `\n\n${citations}`;

  return { content, reasoningContent, rawContent, hintError };
}

async function collectSSEContent(deepseekStream, model, handlers = {}) {
  return consumeDeepSeekSSE(deepseekStream, model, handlers);
}

function extractMessageText(content) {
  if (Array.isArray(content)) {
    return content.filter((c) => c.type === "text").map((c) => String(c.text || "")).join("\n");
  }
  return String(content || "");
}

const DEFAULT_AUTO_HISTORY_WINDOW = 20;

export function messagesToPrompt(messages, historyWindow = 0) {
  if (!messages || messages.length === 0) return "";
  const systemParts = [];
  const conversation = [];
  let lastUserContent = "";

  for (const m of messages) {
    const text = extractMessageText(m.content).trim();
    if (m.role === "system" || m.role === "developer") {
      if (text) systemParts.push(text);
    } else if (m.role === "user" || m.role === "assistant") {
      if (text) conversation.push({ role: m.role, text });
      if (m.role === "user") lastUserContent = text;
    } else if (m.role === "tool") {
      if (text) conversation.push({ role: "tool", text, name: m.name || "tool" });
    }
  }

  const parts = [];
  if (systemParts.length > 0) parts.push(systemParts.join("\n\n"));

  const effectiveWindow =
    historyWindow > 0 ? historyWindow : conversation.length > 1 ? DEFAULT_AUTO_HISTORY_WINDOW : 0;

  if (effectiveWindow > 0 && conversation.length > 1) {
    let start = Math.max(0, conversation.length - effectiveWindow);
    // Never open the transcript on an orphaned tool result: pull the assistant
    // turn that issued the call back into the window.
    while (start > 0 && conversation[start].role === "tool") start -= 1;
    const recent = conversation.slice(start);
    const transcript = recent
      .map((turn) =>
        turn.role === "assistant"
          ? `Assistant: ${turn.text}`
          : turn.role === "tool"
            ? `Tool Result (${turn.name}):\n${turn.text}`
            : `User: ${turn.text}`
      )
      .join("\n\n");
    parts.push(transcript);
  } else if (lastUserContent) {
    parts.push(lastUserContent);
  }

  return parts.join("\n\n").replace(/!\[.*?\]\(.*?\)/g, "");
}

// DeepSeek's web chat rejects a prompt over 32,768 tokens with an SSE
// `event: hint` frame ("Content is too long...", finish_reason
// input_exceeds_limit) and sends no content at all — the client would see an
// empty stream. The upstream tokenizer is not the same as cl100k, so this
// estimator is deliberately a little conservative: word/punct runs, CJK
// weighted per character.
const DEEPSEEK_WEB_PROMPT_TOKEN_BUDGET = 30000;

export function estimateDeepSeekTokens(text) {
  if (!text) return 0;
  const re =
    /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]|[A-Za-z0-9_]+|[^\sA-Za-z0-9_\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;
  let tokens = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const s = m[0];
    const code = s.charCodeAt(0);
    if (code >= 0x3040) tokens += 0.55; // CJK / kana / hangul
    else if (/^[0-9]+$/.test(s)) tokens += s.length <= 3 ? 1 : Math.ceil(s.length / 3); // digits pack ~3 per token
    else if (/^[A-Za-z0-9_]+$/.test(s)) tokens += s.length <= 5 ? 1 : Math.ceil(s.length / 4);
    else tokens += 1;
  }
  return Math.ceil(tokens);
}

async function acquireAccessToken(userToken, signal, log, proxyOptions = null) {
  const cached = tokenCache.get(userToken);
  if (cached && cached.expiresAt > Math.floor(Date.now() / 1000)) {
    return cached.accessToken;
  }

  log?.info?.("DEEPSEEK-WEB", "Acquiring access token from /users/current...");
  const resp = await proxyAwareFetch(`${DEEPSEEK_API_BASE}/v0/users/current`, {
    headers: {
      Authorization: `Bearer ${userToken}`,
      ...FAKE_HEADERS,
    },
    signal: signal ?? undefined,
  }, proxyOptions);

  if (resp.status === 401 || resp.status === 403) {
    throw new Error("Token invalid or expired. Get a new userToken from DeepSeek localStorage");
  }
  if (!resp.ok) throw new Error(`users/current HTTP ${resp.status}`);

  const json = await resp.json();
  if (json?.code && json.code !== 0) {
    const errMsg = json.msg || json?.data?.biz_msg || `error code ${json.code}`;
    tokenCache.delete(userToken);
    throw new Error(`DeepSeek rejected token: ${errMsg}`);
  }
  const bizData = json?.data?.biz_data || json?.biz_data;
  if (!bizData?.token) {
    const errMsg = json?.msg || json?.data?.biz_msg || "Unknown error";
    throw new Error(`Failed to acquire token: ${errMsg}`);
  }

  const accessToken = bizData.token;
  evictOldest(tokenCache);
  tokenCache.set(userToken, {
    accessToken,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });

  log?.info?.("DEEPSEEK-WEB", `Access token acquired (${accessToken.length} chars)`);
  return accessToken;
}

function parseDeepSeekErrorPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  const code = typeof payload.code === "number" ? payload.code : undefined;
  const msg = payload.msg;
  const bizMsg = payload.data?.biz_msg;
  const messageRaw = typeof msg === "string" ? msg : typeof bizMsg === "string" ? bizMsg : "";
  if (code !== undefined && code !== 0) {
    return { code, message: messageRaw || `DeepSeek error ${code}` };
  }
  return null;
}

async function createSession(accessToken, signal, proxyOptions = null) {
  const resp = await proxyAwareFetch(`${DEEPSEEK_API_BASE}/v0/chat_session/create`, {
    method: "POST",
    headers: {
      ...FAKE_HEADERS,
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({}),
    signal: signal ?? undefined,
  }, proxyOptions);

  if (!resp.ok) throw new Error(`chat_session/create HTTP ${resp.status}`);
  const json = await resp.json();
  const bizData = json?.data?.biz_data || json?.biz_data;
  const id = bizData?.chat_session?.id;
  if (!id) throw new Error(`No session id: code=${json?.code}`);
  return id;
}

async function deleteSessionOnDeepSeek(accessToken, sessionId, proxyOptions = null) {
  try {
    await proxyAwareFetch(`${DEEPSEEK_API_BASE}/v0/chat_session/delete`, {
      method: "POST",
      headers: {
        ...FAKE_HEADERS,
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ chat_session_id: sessionId }),
    }, proxyOptions);
  } catch {}
}

function wrapStreamWithCleanup(responseStream, cleanup) {
  const reader = responseStream.getReader();
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        cleanup().catch(() => {});
        return;
      }
      controller.enqueue(value);
    },
    cancel() {
      reader.cancel();
      cleanup().catch(() => {});
    },
  });
}

const UPLOAD_PATH = "/api/v0/file/upload_file";
const FETCH_FILES_PATH = "/api/v0/file/fetch_files";

async function getPowChallenge(accessToken, signal, proxyOptions = null, targetPath = "/api/v0/chat/completion") {
  const resp = await proxyAwareFetch(`${DEEPSEEK_API_BASE}/v0/chat/create_pow_challenge`, {
    method: "POST",
    headers: {
      ...FAKE_HEADERS,
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ target_path: targetPath }),
    signal: signal ?? undefined,
  }, proxyOptions);
  if (!resp.ok) throw new Error(`create_pow_challenge HTTP ${resp.status}`);
  const json = await resp.json();
  const bizData = json?.data?.biz_data || json?.biz_data;
  if (!bizData?.challenge?.challenge) throw new Error(`No PoW challenge: code=${json?.code}`);
  return bizData.challenge;
}

function visionFileKey(userToken, digest) {
  return `${userToken}:${digest}`;
}

function digestOf(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function bizDataOf(json) {
  return json?.data?.biz_data || json?.biz_data || null;
}

/**
 * Upload one image to DeepSeek's file service and return its file id.
 * The web client sends the PoW for the upload target path plus three headers:
 * X-File-Size, X-Model-Type, X-Thinking-Enabled.
 */
async function uploadImageFile(accessToken, image, { modelType, thinkingEnabled }, signal, log, proxyOptions = null) {
  const powChallenge = await getPowChallenge(accessToken, signal, proxyOptions, UPLOAD_PATH);
  const powAnswer = await solvePow(powChallenge, signal);
  const form = new FormData();
  const filename = `image-${image.digest.slice(0, 12)}.${extensionForMime(image.mime)}`;
  form.append("file", new Blob([image.buffer], { type: image.mime }), filename);

  const resp = await proxyAwareFetch(`${DEEPSEEK_API_BASE}/v0/file/upload_file`, {
    method: "POST",
    headers: {
      ...FAKE_HEADERS,
      Authorization: `Bearer ${accessToken}`,
      "X-Ds-Pow-Response": powAnswer,
      "X-File-Size": String(image.buffer.length),
      "X-Model-Type": modelType || "default",
      "X-Thinking-Enabled": thinkingEnabled ? "1" : "0",
    },
    body: form,
    signal: signal ?? undefined,
  }, proxyOptions);

  const json = await resp.json().catch(() => null);
  const biz = bizDataOf(json);
  if (!resp.ok || !biz?.id) {
    const msg = json?.msg || biz?.biz_msg || `upload_file HTTP ${resp.status}`;
    throw new Error(`DeepSeek image upload failed: ${msg}`);
  }
  log?.info?.("DEEPSEEK-WEB", `Image uploaded (${image.buffer.length} bytes, ${image.mime}) -> ${biz.id}`);
  return biz.id;
}

/**
 * Poll the file service until every id is parsed and passes the audit.
 * The chat call must not reference a PENDING/PARSING file: the model answers
 * without the image, silently.
 */
async function waitForFilesReady(accessToken, fileIds, signal, log, proxyOptions = null, timeoutMs = 60000) {
  const pending = new Set(fileIds.filter(Boolean));
  if (pending.size === 0) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const query = [...pending].map((id) => `file_ids=${encodeURIComponent(id)}`).join("&");
    const resp = await proxyAwareFetch(`${DEEPSEEK_API_BASE}/v0/file/fetch_files?${query}`, {
      headers: { ...FAKE_HEADERS, Authorization: `Bearer ${accessToken}` },
      signal: signal ?? undefined,
    }, proxyOptions);
    if (!resp.ok) throw new Error(`fetch_files HTTP ${resp.status}`);
    const json = await resp.json().catch(() => null);
    const files = bizDataOf(json)?.files;
    if (!Array.isArray(files) || files.length === 0) throw new Error("fetch_files returned no files");
    for (const file of files) {
      const id = file?.id;
      if (!id) continue;
      if (file.error_code || ["FAILED", "ERROR"].includes(String(file.status || "").toUpperCase())) {
        throw new Error(`DeepSeek rejected the image (${file.error_code || file.status})`);
      }
      if (["fail", "reject", "block"].includes(String(file.audit_result || "").toLowerCase())) {
        throw new Error("DeepSeek image audit rejected the image");
      }
      if (String(file.status || "").toUpperCase() === "SUCCESS") pending.delete(id);
    }
    if (pending.size === 0) return;
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error("DeepSeek image processing timed out");
}

/**
 * Resolve every image block in `messages` to a DeepSeek file id.
 *
 * Returns `{ messages, images, fileIds, markerToFileId, warnings }`:
 *   messages      - image blocks replaced with `[Attached image N]` markers
 *   images        - `[{ marker, url }]` in document order
 *   fileIds       - every uploaded id (sent as ref_file_ids)
 *   markerToFileId- marker -> file id, so the prompt only references what it shows
 *   warnings      - human-readable notes for images that could not be uploaded
 *
 * Images are uploaded once per (account, digest) and the id is reused, which is
 * what the web client does when the same screenshot is sent again.
 */
async function prepareVisionMessages(messages, { accessToken, userToken, modelType, thinkingEnabled, signal, log, proxyOptions }) {
  const { messages: rewritten, images } = rewriteVisionMessages(messages);
  const markerToFileId = new Map();
  const warnings = [];
  if (images.length === 0) return { messages: rewritten, images, fileIds: [], markerToFileId, warnings };

  if (images.length > VISION_MAX_IMAGES) {
    warnings.push(`only the first ${VISION_MAX_IMAGES} images are sent (${images.length} attached)`);
  }
  let totalBytes = 0;
  const toUpload = [];
  const fileIds = [];

  for (const img of images.slice(0, VISION_MAX_IMAGES)) {
    const loaded = await loadImageBytes(img.url, { fetchImageAsBase64, parseDataUri });
    if (!loaded) {
      warnings.push(`${img.marker}: could not read image bytes`);
      continue;
    }
    totalBytes += loaded.buffer.length;
    if (totalBytes > VISION_MAX_TOTAL_BYTES) {
      warnings.push(`${img.marker}: skipped, total image size over the limit`);
      continue;
    }
    const digest = digestOf(loaded.buffer);
    const cacheKey = visionFileKey(userToken, digest);
    const cached = visionFileCache.get(cacheKey);
    if (cached) {
      markerToFileId.set(img.marker, cached);
      if (!fileIds.includes(cached)) fileIds.push(cached);
      continue;
    }
    toUpload.push({ img, buffer: loaded.buffer, mime: loaded.mime, digest, cacheKey });
  }

  for (const item of toUpload) {
    try {
      const id = await uploadImageFile(
        accessToken,
        item,
        { modelType, thinkingEnabled },
        signal,
        log,
        proxyOptions
      );
      visionFileCache.set(item.cacheKey, id);
      markerToFileId.set(item.img.marker, id);
      if (!fileIds.includes(id)) fileIds.push(id);
    } catch (err) {
      warnings.push(`${item.img.marker}: upload failed (${err.message})`);
    }
  }

  if (fileIds.length > 0) {
    try {
      await waitForFilesReady(accessToken, fileIds, signal, log, proxyOptions);
    } catch (err) {
      warnings.push(`image processing: ${err.message}`);
    }
  }

  return { messages: rewritten, images, fileIds, markerToFileId, warnings };
}

export class DeepSeekWebExecutor extends BaseExecutor {
  constructor() {
    super("deepseek-web", { baseUrl: DEEPSEEK_WEB_BASE });
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null }) {
    const bodyObj = body || {};
    const messages = Array.isArray(bodyObj.messages) ? bodyObj.messages : [];
    const rawCreds = credentials || {};
    const userToken = extractUserToken(rawCreds.apiKey || rawCreds.token);

    if (!userToken) {
      return {
        response: errorResponse(
          400,
          "Invalid credentials: paste your userToken from DeepSeek localStorage (DevTools -> Application -> Local Storage -> chat.deepseek.com -> userToken)"
        ),
        url: COMPLETION_URL,
        headers: {},
        transformedBody: body,
      };
    }

    const { modelType, thinkingEnabled, searchEnabled } = resolveModelOptions(model, bodyObj);
    const psd = rawCreds.providerSpecificData || {};
    // A real browser keeps one chat session per thread and never deletes it.
    // Creating + deleting a session on every request is both visible server-side
    // and loses the thread context (parent_message_id resets to null), so persist
    // by default; `persistSession: false` restores the old create/delete-per-turn
    // behaviour for anyone who needs a clean session each time.
    const persistSession = psd.persistSession !== false;
    const historyWindow = typeof psd.historyWindow === "number" && psd.historyWindow > 0 ? psd.historyWindow : 0;
    const conversationKey = deriveConversationKey(bodyObj);
    const cacheKey = sessionCacheKey(userToken, conversationKey);
    pruneExpiredSessions();

    try {
      const accessToken = await acquireAccessToken(userToken, signal, log, proxyOptions);
      const toolChoice = resolveToolChoice(bodyObj);
      const toolMode = hasTools(bodyObj) && toolChoice !== "none";
      const toolPrompt = toolMode ? buildToolSystemPrompt(bodyObj.tools, { toolChoice }) : "";

      // chatCore injects the same tool contract for every web-cookie provider.
      // Drop that copy so the prompt carries exactly one contract, then flatten
      // the history into an ordered transcript: assistant tool_calls and tool
      // results stay in place instead of being appended after the last turn.
      const toolContractMsg = toolPrompt ? [{ role: "system", content: toolPrompt }] : [];

      // Vision: the web API takes images as ref_file_ids, not content blocks.
      // Replace every image block with a `[Attached image N]` marker, upload
      // the bytes through the file service, and remember which marker maps to
      // which file id. Runs BEFORE the tool transcript so the markers survive
      // the flattening (buildToolTranscript keeps text only).
      // chatCore may hand over OpenAI content blocks; a client on the Responses
      // or Claude endpoint has already been translated to the same shape by the
      // time the executor runs (input_image -> image_url, Claude image -> data
      // URI), so one rewrite path covers every source format.
      const vision = await prepareVisionMessages(messages, {
        accessToken,
        userToken,
        modelType,
        thinkingEnabled,
        signal,
        log,
        proxyOptions,
      });
      if (vision.warnings.length > 0) {
        log?.warn?.("DEEPSEEK-WEB", `vision: ${vision.warnings.join("; ")}`);
      }
      const visionMessages = vision.messages;
      if (vision.fileIds.length > 0) {
        log?.info?.("DEEPSEEK-WEB", `vision: ${vision.fileIds.length} image(s) attached`);
      }

      let transcript = toolMode ? buildToolTranscript(stripInjectedToolContract(visionMessages)) : visionMessages;
      let activeContract = toolPrompt;
      // Hashes before any fitting: used to tell whether the fitter changed the
      // conversation turns (dropped / truncated). A fitted transcript no longer
      // matches what DeepSeek holds server-side, so resume must be disabled.
      const preFitTurns = transcript.filter((m) => m.role !== "system" && m.role !== "developer");
      const preFitHashes = transcriptHashes(preFitTurns);

      const buildPromptFrom = (contract, turnsSlice) =>
        messagesToPrompt(
          [...(contract ? [{ role: "system", content: contract }] : []), ...turnsSlice],
          historyWindow
        ) || contract || "";

      let fittedPrompt = buildPromptFrom(activeContract, transcript);
      let fittedTokens = estimateDeepSeekTokens(fittedPrompt);
      if (fittedTokens > DEEPSEEK_WEB_PROMPT_TOKEN_BUDGET) {
        const beforeTokens = fittedTokens;

        // 1) Compact the tool contract (description/schema prose) before
        //    touching the conversation: the contract is the biggest fixed cost.
        if (toolMode) {
          for (const detail of ["compact", "minimal"]) {
            const compactPrompt = buildToolSystemPrompt(bodyObj.tools, { toolChoice, detail });
            if (!compactPrompt) break;
            const candidate = buildPromptFrom(compactPrompt, transcript);
            const tokens = estimateDeepSeekTokens(candidate);
            if (tokens < fittedTokens) {
              activeContract = compactPrompt;
              fittedPrompt = candidate;
              fittedTokens = tokens;
            }
            if (fittedTokens <= DEEPSEEK_WEB_PROMPT_TOKEN_BUDGET) break;
          }
        }

        // 2) Drop the oldest conversation turns until it fits.
        if (fittedTokens > DEEPSEEK_WEB_PROMPT_TOKEN_BUDGET) {
          const sys = transcript.filter((m) => m.role === "system" || m.role === "developer");
          const conv = transcript.filter((m) => m.role !== "system" && m.role !== "developer");
          while (fittedTokens > DEEPSEEK_WEB_PROMPT_TOKEN_BUDGET && conv.length > 1) {
            conv.shift();
            while (conv.length > 1 && conv[0].role === "tool") conv.shift();
            transcript = [...sys, ...conv];
            fittedPrompt = buildPromptFrom(activeContract, transcript);
            fittedTokens = estimateDeepSeekTokens(fittedPrompt);
          }
        }

        // 3) Truncate the largest remaining message bodies (client system
        //    prompts included — they are often the biggest single block).
        for (let pass = 0; pass < 4 && fittedTokens > DEEPSEEK_WEB_PROMPT_TOKEN_BUDGET; pass++) {
          const candidates = transcript
            .map((m) => ({ m, len: extractMessageText(m.content).length }))
            .filter((x) => x.len >= 2000)
            .sort((a, b) => b.len - a.len);
          if (candidates.length === 0) break;
          let changed = false;
          for (const { m, len } of candidates) {
            if (fittedTokens <= DEEPSEEK_WEB_PROMPT_TOKEN_BUDGET) break;
            const text = extractMessageText(m.content);
            const keep = Math.max(1000, Math.floor(len * 0.5));
            m.content = `${text.slice(0, keep)}\n…[truncated ${len - keep} chars to fit the model input limit]…`;
            fittedPrompt = buildPromptFrom(activeContract, transcript);
            fittedTokens = estimateDeepSeekTokens(fittedPrompt);
            changed = true;
          }
          if (!changed) break;
        }

        log?.info?.(
          "DEEPSEEK-WEB",
          `prompt fitted: ${beforeTokens} -> ${fittedTokens} est tokens (budget ${DEEPSEEK_WEB_PROMPT_TOKEN_BUDGET})`
        );
      }
      const promptMessages = [
        ...(activeContract ? [{ role: "system", content: activeContract }] : []),
        ...transcript,
      ];

      // The hash chain covers the conversation turns only. System messages are
      // left out on purpose: the tool contract carries a per-request nonce and
      // Hermes rewrites its own system prompt as the session grows (time, tool
      // list, memory), so hashing them would break the prefix at index 0 and
      // resume would never trigger. System instructions are re-sent in full on
      // every request anyway.
      const turns = transcript.filter((m) => m.role !== "system" && m.role !== "developer");
      const fullHashes = transcriptHashes(turns);
      // Did fitting change the conversation turns (dropped or truncated)? Then
      // the thread DeepSeek holds server-side still carries the untrimmed
      // history, and continuing it puts the over-budget context back in the
      // model's window — the upstream rejects that with a hint error and an
      // empty stream. A fitted prompt must start a fresh thread.
      const transcriptFitted =
        turns.length !== preFitTurns.length ||
        fullHashes.some((h, i) => h !== preFitHashes[i]);
      const explicitRefIds = Array.isArray(bodyObj.ref_file_ids) ? bodyObj.ref_file_ids : [];

      // Resume vs fresh thread, decided after the session cache lookup below:
      // on a known thread DeepSeek already holds every turn we sent, so only the
      // new tail (the user message, or the assistant tool_call + tool result
      // pair of an agent loop) goes on the wire, exactly like the web UI. The
      // tool contract is re-stated so the protocol survives server-side trimming.
      let resumeEntry = persistSession ? sessionCache.get(cacheKey) : null;
      if (resumeEntry && Date.now() - resumeEntry.lastUsedAt > SESSION_TTL_MS) resumeEntry = null;
      let useResume = false;
      let sentHashes = fullHashes;
      let resumeSkip = "";
      let resumeDeltaTurns = 0;
      let prompt = fittedPrompt;
      if (transcriptFitted && resumeEntry) {
        sessionCache.delete(cacheKey);
        resumeEntry = null;
        resumeSkip = "prompt-fitted";
      }
      // Images that the outgoing prompt actually mentions keep their file id;
      // a marker that fell outside the history window must not drag an
      // unrelated file into ref_file_ids.
      const refIdsFor = (text) => {
        const ids = [];
        for (const img of vision.images) {
          if (!text.includes(img.marker)) continue;
          const id = vision.markerToFileId.get(img.marker);
          if (id && !ids.includes(id)) ids.push(id);
        }
        for (const id of explicitRefIds) if (id && !ids.includes(id)) ids.push(id);
        return ids;
      };
      let refFileIds = refIdsFor(prompt);
      if (resumeEntry && resumeEntry.parentMessageId != null && Array.isArray(resumeEntry.sentHashes)) {
        const k = commonPrefixLength(fullHashes, resumeEntry.sentHashes);
        const delta = k === resumeEntry.sentHashes.length && k < turns.length ? turns.slice(k) : null;
        const lastRole = delta && delta.length > 0 ? delta[delta.length - 1]?.role : null;
        if (!delta) {
          resumeSkip = `k=${k}/${resumeEntry.sentHashes.length} total=${turns.length}`;
        } else if (lastRole !== "user" && lastRole !== "tool") {
          resumeSkip = `lastRole=${lastRole}`;
        }
        if (delta && (lastRole === "user" || lastRole === "tool")) {
          // Keep the system instructions on every resumed turn: DeepSeek holds
          // the old turns server-side, but the system prompt is not replayed for
          // us, and a resumed turn that loses it changes the model's behaviour.
          const systemMsgs = transcript.filter((m) => m.role === "system" || m.role === "developer");
          const deltaPrompt = messagesToPrompt(
            [...(activeContract ? [{ role: "system", content: activeContract }] : []), ...systemMsgs, ...delta],
            10_000
          );
          if (deltaPrompt) {
            const deltaTokens = estimateDeepSeekTokens(deltaPrompt);
            if (deltaTokens > DEEPSEEK_WEB_PROMPT_TOKEN_BUDGET) {
              // The delta alone (system prompt + contract + new turns) is over
              // the input limit: fall back to the fitted full prompt on a fresh
              // thread instead of sending an over-limit resume.
              resumeSkip = `delta=${deltaTokens}>${DEEPSEEK_WEB_PROMPT_TOKEN_BUDGET}`;
            } else {
              prompt = deltaPrompt;
              refFileIds = refIdsFor(prompt);
              sentHashes = fullHashes;
              useResume = true;
              resumeDeltaTurns = delta.length;
            }
          }
        }
      }

      // Captured from the SSE stream (response_message_id / response.message_id)
      // so the next turn of this thread can continue from it like the web UI does.
      let lastAssistantMessageId = null;
      const rememberMessageId = (id) => {
        const n = Number(id);
        if (Number.isFinite(n) && n > 0) lastAssistantMessageId = n;
      };

      const performCompletion = async (sid, parentMessageId = null, resumed = false) => {
        const powChallenge = await getPowChallenge(accessToken, signal, proxyOptions);
        const powAnswer = await solvePow(powChallenge, signal);
        const reqHeaders = {
          ...FAKE_HEADERS,
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          "X-Ds-Pow-Response": powAnswer,
        };
        const requestPayload = {
          chat_session_id: sid,
          parent_message_id: parentMessageId,
          // A resumed thread keeps the model it was created with; the web client
          // omits model_type there, so we do too.
          ...(resumed ? {} : { model_type: modelType }),
          prompt,
          ref_file_ids: refFileIds,
          thinking_enabled: thinkingEnabled,
          search_enabled: searchEnabled,
          action: null,
          preempt: false,
        };
        const resp = await proxyAwareFetch(COMPLETION_URL, {
          method: "POST",
          headers: reqHeaders,
          body: JSON.stringify(requestPayload),
          signal: signal ?? undefined,
        }, proxyOptions);
        return { resp, reqHeaders, requestPayload };
      };

      const acquireSession = async () => {
        if (persistSession) {
          if (resumeEntry) {
            return {
              sessionId: resumeEntry.sessionId,
              parentMessageId: resumeEntry.parentMessageId ?? null,
              reused: true,
            };
          }
          const created = await createSession(accessToken, signal, proxyOptions);
          evictOldest(sessionCache);
          sessionCache.set(cacheKey, {
            sessionId: created,
            parentMessageId: null,
            sentHashes: [],
            createdAt: Date.now(),
            lastUsedAt: Date.now(),
          });
          return { sessionId: created, parentMessageId: null, reused: false };
        }
        return { sessionId: await createSession(accessToken, signal, proxyOptions), parentMessageId: null, reused: false };
      };

      let { sessionId, parentMessageId, reused: reusedSession } = await acquireSession();
      // A resumed thread only accepts a continuation of its own last message;
      // a fresh thread (or a caller with persistSession:false) starts at null.
      if (!useResume) parentMessageId = null;
      log?.info?.(
        "DEEPSEEK-WEB",
        `POST ${COMPLETION_URL}${useResume ? " (resume)" : ""} · prompt ${prompt.length} chars${useResume ? ` (delta of ${resumeDeltaTurns}/${turns.length} turns)` : resumeSkip ? ` (no-resume: ${resumeSkip})` : ""}`,
      );
      let { resp, reqHeaders, requestPayload } = await performCompletion(sessionId, parentMessageId, useResume);

      if (!resp.ok && persistSession && reusedSession) {
        log?.warn?.("DEEPSEEK-WEB", "Reused session failed, retrying with fresh session");
        sessionCache.delete(cacheKey);
        sessionId = await createSession(accessToken, signal, proxyOptions);
        evictOldest(sessionCache);
        sessionCache.set(cacheKey, {
          sessionId,
          parentMessageId: null,
          sentHashes: [],
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
        });
        parentMessageId = null;
        reusedSession = false;
        prompt = buildPromptFrom(activeContract, transcript);
        refFileIds = refIdsFor(prompt);
        sentHashes = fullHashes;
        ({ resp, reqHeaders, requestPayload } = await performCompletion(sessionId, null, false));
      }

      if (!resp.ok) {
        const status = resp.status;
        let errMsg = `DeepSeek API error (${status})`;
        if (status === 401 || status === 403) {
          tokenCache.delete(userToken);
          errMsg = "DeepSeek token expired. Get a fresh userToken from localStorage.";
        } else if (status === 429) {
          errMsg = "DeepSeek rate limited. Wait and retry.";
        }
        try {
          const errBody = await resp.json();
          if (errBody?.code && errBody.code !== 0) {
            errMsg = `DeepSeek error ${errBody.code}: ${errBody.msg}`;
          }
        } catch {}

        if (persistSession) sessionCache.delete(cacheKey);
        deleteSessionOnDeepSeek(accessToken, sessionId).catch(() => {});
        return {
          response: errorResponse(status, errMsg),
          url: COMPLETION_URL,
          headers: reqHeaders,
          transformedBody: requestPayload,
        };
      }

      const ct = resp.headers.get("content-type") || "";
      if (ct.includes("application/json")) {
        try {
          const json = await resp.json();
          const parsed = parseDeepSeekErrorPayload(json);
          if (parsed) {
            const errMsg = `DeepSeek error ${parsed.code}: ${parsed.message}`;
            const status = parsed.code === 40003 ? 401 : parsed.code === 40002 ? 429 : 502;
            if (parsed.code === 40003) tokenCache.delete(userToken);
            if (persistSession) sessionCache.delete(cacheKey);
            deleteSessionOnDeepSeek(accessToken, sessionId).catch(() => {});
            return {
              response: errorResponse(status, errMsg, parsed.code),
              url: COMPLETION_URL,
              headers: reqHeaders,
              transformedBody: requestPayload,
            };
          }
          if (!persistSession) deleteSessionOnDeepSeek(accessToken, sessionId).catch(() => {});
          return {
            response: new Response(JSON.stringify(json), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
            url: COMPLETION_URL,
            headers: reqHeaders,
            transformedBody: requestPayload,
          };
        } catch {}
      }

      // End-of-turn bookkeeping: a persisted thread keeps its session and records
      // the assistant message id for the next turn; a one-shot session is deleted
      // (old behaviour) when persistSession is false.
      const finalizeSession = async () => {
        if (persistSession) {
          const entry = sessionCache.get(cacheKey);
          if (entry) {
            if (lastAssistantMessageId != null) entry.parentMessageId = lastAssistantMessageId;
            entry.sentHashes = sentHashes;
            entry.lastUsedAt = Date.now();
          }
          return;
        }
        await deleteSessionOnDeepSeek(accessToken, sessionId);
      };

      const clientModel = typeof model === "string" && model.trim() ? model.trim() : "deepseek-web";

      if (stream !== false) {
        if (toolMode) {
          // The web backend only speaks text, so a tool call can only be
          // classified once the answer is complete. Thinking fragments are
          // still forwarded live, so a long think never looks like a stalled
          // stream to the client while the answer is buffered.
          const encoder = new TextEncoder();
          const id = `chatcmpl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const created = Math.floor(Date.now() / 1000);
          let roleEmitted = false;

          const outStream = new ReadableStream({
            async start(controller) {
              const emit = (obj) => {
                try {
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
                } catch {}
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
                } catch {}
              };

              try {
                let consumed = await consumeDeepSeekSSE(resp.body, clientModel, {
                  onThinking: (text) => {
                    ensureRole();
                    chunk({ reasoning_content: text });
                  },
                  onMessageId: rememberMessageId,
                  tools: bodyObj.tools,
                });
                let parsed = parseToolCallReply(consumed.rawContent || consumed.content, bodyObj.tools);

                // Announced-intent retry: the model said "Let me call X" and
                // stopped. Continue the same thread once with a nudge; without
                // this the agent turn dies with zero tool calls.
                if (parsed.calls.length === 0 && !consumed.hintError &&
                    lastAssistantMessageId != null &&
                    looksLikeUnexecutedIntent(consumed.rawContent || consumed.content)) {
                  log?.info?.("DEEPSEEK-WEB", "Reply announced a tool but emitted no call — retrying with a nudge");
                  const retryPrompt = prompt;
                  prompt = UNEXECUTED_INTENT_NUDGE;
                  const nudged = await performCompletion(sessionId, lastAssistantMessageId, true);
                  prompt = retryPrompt;
                  if (nudged.resp.ok) {
                    const retried = await consumeDeepSeekSSE(nudged.resp.body, clientModel, {
                      onThinking: (text) => {
                        ensureRole();
                        chunk({ reasoning_content: text });
                      },
                      onMessageId: rememberMessageId,
                      tools: bodyObj.tools,
                    });
                    const retriedParsed = parseToolCallReply(retried.rawContent || retried.content, bodyObj.tools);
                    if (retriedParsed.calls.length > 0) {
                      consumed = retried;
                      parsed = retriedParsed;
                    }
                  }
                }
                await finalizeSession();
                const { content, rawContent, hintError } = consumed;
                if (hintError && !content && !rawContent) {
                  const kind = classifyHintError(hintError);
                  ensureRole();
                  emit({ error: { message: hintError, type: kind.type, code: kind.code } });
                  close();
                  return;
                }

                // Parse from RAW so DSML tags survive cleanDeepSeekToken, then
                // strip the transport markers (FINISHED, citations, leftover
                // markup) out of whatever text we forward as content.
                // Always the PARSED (scrubbed) text in tool mode: the raw
                // `content` accumulator only strips whole DSML blocks and can
                // still carry a parameter value from an unbound/truncated one.
                const messageText = formatStreamContent(parsed.content || "", clientModel);

                if (parsed.calls.length > 0) {
                  ensureRole();
                  if (messageText) chunk({ content: messageText });
                  // emitToolCallChunks terminates the choice with
                  // finish_reason "tool_calls".
                  emitToolCallChunks(chunk, ensureRole, parsed.calls);
                  close();
                  return;
                }

                ensureRole();
                if (messageText) chunk({ content: messageText });
                chunk({}, "stop");
                close();
              } catch (err) {
                finalizeSession().catch(() => {});
                try {
                  controller.error(err);
                } catch {}
              }
            },
            cancel() {},
          });
          return {
            response: new Response(outStream, {
              status: 200,
              headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
            }),
            url: COMPLETION_URL,
            headers: reqHeaders,
            transformedBody: requestPayload,
          };
        }

        const openaiStream = transformSSE(resp.body, clientModel, { onMessageId: rememberMessageId, tools: bodyObj.tools });
        const wrappedStream = wrapStreamWithCleanup(openaiStream, finalizeSession);
        return {
          response: new Response(wrappedStream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
          }),
          url: COMPLETION_URL,
          headers: reqHeaders,
          transformedBody: requestPayload,
        };
      }

      let consumedNonStream = await collectSSEContent(resp.body, clientModel, {
        onMessageId: rememberMessageId,
        tools: bodyObj.tools,
      });
      let parsedNonStream = toolMode
        ? parseToolCallReply(consumedNonStream.rawContent || consumedNonStream.content, bodyObj.tools)
        : { content: "", calls: [] };
      if (toolMode && parsedNonStream.calls.length === 0 && !consumedNonStream.hintError &&
          lastAssistantMessageId != null &&
          looksLikeUnexecutedIntent(consumedNonStream.rawContent || consumedNonStream.content)) {
        log?.info?.("DEEPSEEK-WEB", "Reply announced a tool but emitted no call — retrying with a nudge");
        const retryPrompt = prompt;
        prompt = UNEXECUTED_INTENT_NUDGE;
        const nudged = await performCompletion(sessionId, lastAssistantMessageId, true);
        prompt = retryPrompt;
        if (nudged.resp.ok) {
          const retried = await collectSSEContent(nudged.resp.body, clientModel, {
            onMessageId: rememberMessageId,
            tools: bodyObj.tools,
          });
          const retriedParsed = parseToolCallReply(retried.rawContent || retried.content, bodyObj.tools);
          if (retriedParsed.calls.length > 0) {
            consumedNonStream = retried;
            parsedNonStream = retriedParsed;
          }
        }
      }
      await finalizeSession();
      const { content, reasoningContent, rawContent, hintError } = consumedNonStream;
      if (hintError && !content) {
        const kind = classifyHintError(hintError);
        return {
          response: errorResponse(kind.status, `DeepSeek: ${hintError}`, kind.code),
          url: COMPLETION_URL,
          headers: reqHeaders,
          transformedBody: requestPayload,
        };
      }

      let finalContent = content;
      if (toolMode) {
        const parsed = parsedNonStream;
        if (parsed.calls.length > 0) {
          return {
            response: new Response(JSON.stringify(buildToolCallResponse({
              model: clientModel,
              messageText: formatStreamContent(parsed.content || "", clientModel) || null,
              calls: parsed.calls,
              reasoningContent,
            })), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
            url: COMPLETION_URL,
            headers: reqHeaders,
            transformedBody: requestPayload,
          };
        }
        finalContent = formatStreamContent(parsed.content || "", clientModel);
      }

      const message = { role: "assistant", content: finalContent };
      if (reasoningContent) message.reasoning_content = reasoningContent;
      const openaiResponse = {
        id: `chatcmpl-${Date.now()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: model || modelType,
        choices: [
          {
            index: 0,
            message,
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      };
      return {
        response: new Response(JSON.stringify(openaiResponse), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
        url: COMPLETION_URL,
        headers: reqHeaders,
        transformedBody: requestPayload,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log?.error?.("DEEPSEEK-WEB", `Execute failed: ${msg}`);
      if (err instanceof Error && err.name === "AbortError") {
        return {
          response: errorResponse(499, "Request cancelled"),
          url: COMPLETION_URL,
          headers: {},
          transformedBody: body,
        };
      }
      return {
        response: errorResponse(502, `DeepSeek error: ${msg}`),
        url: COMPLETION_URL,
        headers: {},
        transformedBody: body,
      };
    }
  }
}
