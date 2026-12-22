// Yiaho Web executor (www.yiaho.com, category free / noAuth).
//
// yiaho.com is a WordPress site running AI Engine Pro (MeowApps MWAI). The chat
// widget is an anonymous MWAI chatbot: no account, no API key, no cookie from a
// logged-in user. Everything is reachable with a browser-ish request plus the
// site's own anti-bot cookie.
//
// Protocol facts (measured 2026-12-22 against the live site):
//
//   WAF: o2switch Tiger Protect. GET of an HTML page answers 503 "Test de
//   sécurité" with a JS challenge. The REST namespace is not challenged the same
//   way: the FIRST POST to /wp-json/mwai/v1/start_session answers 307 and sets
//   `o2s-chl` (32 hex). Repeating the POST with that cookie answers 200:
//     {"success":true,"sessionId":"<32 hex>","restNonce":"a5a0aa0cbd"}
//   and sets `mwai_session_id`. Both cookies + X-WP-Nonce are required on submit.
//
//   POST /wp-json/mwai-ui/v1/chats/submit   (X-WP-Nonce: <restNonce>)
//     body: {botId, customId:null, session, chatId, contextId, messages:[], newMessage, ...}
//     stream:false -> {success, reply, images, actions, shortcuts, blocks, usage, responseId}
//     stream:true  -> text/event-stream
//         data: {"type":"live","data":"<delta>"}
//         data: {"type":"end","data":"<json of the full reply>"}
//         data: {"type":"error","data":"<message>","overLimit":false}
//
//   Rate limit: opening a NEW chatId repeatedly answers 500
//     "Trop de nouvelles conversations ouvertes en peu de temps."
//   A stable chatId per gateway process avoids it entirely, and the server does
//   not carry conversation memory for an anonymous session (measured: reusing a
//   chatId with an empty `messages` array loses the earlier turns), so the whole
//   transcript is flattened into `newMessage` on every call.
//
//   The server strips every message whose role is not user/assistant out of the
//   `messages` array, so the transcript cannot be sent as structured turns: it is
//   one prompt string, exactly like the Yuanbao / DeepSeek Web lanes.
//
// Tool calling: the bot has no native tools[]. Same bridge as DeepSeek Web
// (deepseekWebToolBridge): the OpenAI `tools` catalogue is serialised into the
// prompt, the reply is parsed back into `tool_calls`. Verified live:
//   contract + "list the files in /tmp" -> <tool>{"name":"bash",...}</tool> ->
//   parsed to {name:"bash", arguments:{command:"ls -la /tmp"}}.

import crypto from "node:crypto";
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
} from "./deepseekWebToolBridge.js";

const YIAHO_BASE = "https://www.yiaho.com";
const START_SESSION_URL = `${YIAHO_BASE}/wp-json/mwai/v1/start_session`;
const SUBMIT_URL = `${YIAHO_BASE}/wp-json/mwai-ui/v1/chats/submit`;

const CLIENT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

// Prompt budget in CHARACTERS, measured on the live site 2026-12-22: a prompt of
// 7984 chars answered 200, 8004 chars answered 500 "Oops! Something went wrong
// on the server" (the PHP error the site returns when the prompt is over its
// input cap). The cap is 8000 chars of `newMessage`. Keep headroom below it.
// The earlier 24k-token budget was wrong: it let a 10-tool agent prompt of
// 24,912 chars through, which the upstream rejects outright.
const YIAHO_WEB_CHAR_BUDGET = Number(process.env.YIAHO_WEB_CHAR_BUDGET || 7600);

// Measured chatbot catalogue: botId -> { contextId, page }. A botId that is not
// in this table falls back to the site's default chatbot (measured: every unknown
// id answers with prompt_tokens 210, the default bot's prompt).
export const YIAHO_BOT_MAP = {
  deepseek: { botId: "deepseek", contextId: 16169, page: "/deepseek-gratuit-illimite/" },
  "gpt-6-luna": { botId: "chatbot-gpt-5-6", contextId: 8440, page: "/gpt-6-gratuit/" },
  "gpt-5-6": { botId: "chatbot-gpt-5-6", contextId: 15103, page: "/gpt-5-6-gratuit-illimite/" },
  "chatgpt-5-agi": { botId: "CHATGPT-AGI", contextId: 5609, page: "/chatgpt-5-agi/" },
  "grok-4": { botId: "Grok4", contextId: 7826, page: "/grok-4-gratuit/" },
  // raw botIds accepted as-is
  "chatbot-gpt-5-6": { botId: "chatbot-gpt-5-6", contextId: 8440, page: "/gpt-6-gratuit/" },
  "chatgpt-agi": { botId: "CHATGPT-AGI", contextId: 5609, page: "/chatgpt-5-agi/" },
  grok4: { botId: "Grok4", contextId: 7826, page: "/grok-4-gratuit/" },
};

export function resolveYiahoBot(model) {
  const raw = String(model || "deepseek").trim();
  const lower = raw.toLowerCase();
  const hit = YIAHO_BOT_MAP[lower];
  if (hit) return { ...hit, display: raw };
  // passthrough: a raw MWAI botId from the site
  return { botId: raw, contextId: null, page: "/", display: raw };
}

// ------------------------------------------------------------ prompt assembly

export function extractYiahoMessageText(content) {
  if (Array.isArray(content)) {
    return content
      .filter((c) => c && (c.type === "text" || typeof c.text === "string"))
      .map((c) => String(c.text || ""))
      .join("\n");
  }
  return typeof content === "string" ? content : content == null ? "" : String(content);
}

/**
 * Flatten an OpenAI transcript into the single `newMessage` string MWAI takes.
 * System/developer turns go first, then the conversation in order. Assistant
 * `tool_calls` and `tool` results arrive already rendered as text by
 * buildToolTranscript, so they keep their place.
 */
export function messagesToYiahoPrompt(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const systemParts = [];
  const turns = [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const text = extractYiahoMessageText(m.content).trim();
    if (m.role === "system" || m.role === "developer") {
      if (text) systemParts.push(text);
      continue;
    }
    if (m.role === "user" || m.role === "assistant" || m.role === "tool") {
      if (!text) continue;
      turns.push({ role: m.role, text, name: m.name || "tool" });
    }
  }
  const parts = [];
  if (systemParts.length > 0) parts.push(systemParts.join("\n\n"));
  if (turns.length > 0) {
    parts.push(
      turns
        .map((t) => {
          if (t.role === "assistant") return `Assistant: ${t.text}`;
          if (t.role === "tool") return `Tool Result (${t.name}):\n${t.text}`;
          return `User: ${t.text}`;
        })
        .join("\n\n")
    );
  }
  return parts.join("\n\n").trim();
}

/** Conservative token estimate: CJK ~0.55 tok/char, ASCII ~4 chars/token. */
export function estimateYiahoWebTokens(text) {
  if (!text) return 0;
  const s = String(text);
  const cjk = (s.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) || []).length;
  const rest = s.length - cjk;
  return Math.ceil(cjk * 0.55 + rest / 4);
}

/**
 * The last-resort tool contract: one line per tool with its name, a clipped
 * description and the required parameter names. Used when the full contract
 * (even in "minimal" detail) cannot fit the 8000-char input cap — an agent CLI
 * sends 10+ tools with long descriptions, and the catalogue alone then exceeds
 * the whole budget.
 */
export function buildTinyToolContract(tools, toolChoice) {
  const list = Array.isArray(tools) ? tools : [];
  const lines = [];
  for (const t of list) {
    const fn = t?.function || t;
    const name = typeof fn?.name === "string" ? fn.name.trim() : "";
    if (!name) continue;
    const desc = typeof fn?.description === "string" ? fn.description.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    const props = fn?.parameters?.properties || fn?.input_schema?.properties || {};
    const required = Array.isArray(fn?.parameters?.required)
      ? fn.parameters.required
      : Array.isArray(fn?.input_schema?.required)
        ? fn.input_schema.required
        : [];
    const argNames = Object.keys(props);
    const args = argNames
      .map((k) => (required.includes(k) ? k : `${k}?`))
      .join(", ");
    lines.push(`- ${name}(${args})${desc ? `: ${desc}` : ""}`);
  }
  if (lines.length === 0) return "";
  const forced =
    typeof toolChoice === "object" && toolChoice?.name
      ? `\nYou MUST call "${toolChoice.name}" now, nothing else.`
      : toolChoice === "required"
        ? "\nYou MUST call one of these tools now, nothing else."
        : "";
  return (
    "You can call client tools. Reply ONLY with one line:\n" +
    '<tool>{"name":"<tool>","arguments":{...}}</tool>\n' +
    "A code block is NOT executed. One block per reply; after a successful result answer in text." +
    forced +
    "\nTools:\n" +
    lines.join("\n")
  );
}

/**
 * Fit the flattened prompt under `budget` characters (measured upstream cap:
 * 8000 chars of `newMessage`; 7984 accepted, 8004 answers the PHP 500).
 *
 * Order of attack, least destructive first:
 *   1. shrink the tool contract: full -> compact -> minimal -> tiny
 *   2. drop the oldest conversation turns (never the last one)
 *   3. halve the largest remaining message bodies
 *   4. hard-truncate the head of the prompt, keeping the tail (the live turn)
 *
 * Returns { prompt, transcript, contract, trimmed, before, stage }.
 */
export function fitYiahoPrompt({ buildPrompt, transcript, contract, tools, toolChoice, toolMode, budget }) {
  const original = Array.isArray(transcript) ? transcript : [];
  const before = buildPrompt(contract, original).length;
  let turns = original;
  let active = contract;
  let prompt = buildPrompt(active, turns);
  if (prompt.length <= budget) {
    return { prompt, transcript: turns, contract: active, trimmed: false, before, stage: null };
  }

  // 1. contract shapes
  if (toolMode) {
    for (const detail of ["compact", "minimal"]) {
      const candidate = buildToolSystemPrompt(tools, { toolChoice, detail });
      if (!candidate) continue;
      const built = buildPrompt(candidate, turns);
      if (built.length < prompt.length) {
        active = candidate;
        prompt = built;
        if (prompt.length <= budget) {
          return { prompt, transcript: turns, contract: active, trimmed: true, before, stage: `contract-${detail}` };
        }
      }
    }
    const tiny = buildTinyToolContract(tools, toolChoice);
    if (tiny) {
      const built = buildPrompt(tiny, turns);
      if (built.length < prompt.length) {
        active = tiny;
        prompt = built;
        if (prompt.length <= budget) {
          return { prompt, transcript: turns, contract: active, trimmed: true, before, stage: "contract-tiny" };
        }
      }
    }
  }

  // 2. the agent's own system prompt is usually what blows the budget (a Hermes
  //    run sends ~24k chars of it). Keep its TAIL — the closing rules — at a
  //    quarter of the budget, then drop oldest turns. Dropping the system turn
  //    outright loses the agent's constraints; trimming it keeps them.
  const systemIdx = turns.findIndex((t) => t.role === "system");
  if (systemIdx >= 0 && String(turns[systemIdx].content || "").length > budget / 4) {
    const kept = turns.map((t) => ({ ...t }));
    const text = String(kept[systemIdx].content || "");
    kept[systemIdx].content = `…${text.slice(text.length - Math.floor(budget / 4))}`;
    turns = kept;
    prompt = buildPrompt(active, turns);
  }
  while (prompt.length > budget && turns.length > 1) {
    // never drop the system turn here: it was just trimmed, and the live user
    // turn is the last element — drop from the oldest non-system turn
    const dropAt = turns.findIndex((t) => t.role !== "system");
    if (dropAt < 0 || dropAt >= turns.length - 1) break;
    turns = turns.filter((_, i) => i !== dropAt);
    while (turns.length > 1 && turns[0].role === "tool") turns = turns.slice(1);
    prompt = buildPrompt(active, turns);
  }
  if (prompt.length <= budget) {
    return { prompt, transcript: turns, contract: active, trimmed: true, before, stage: "drop-turns" };
  }

  // 3. halve the largest bodies, system prompt included but weighted lower:
  //    the system prompt carries the agent's own rules, the tail is the task.
  const working = turns.map((t) => ({ ...t }));
  for (let round = 0; round < 12 && prompt.length > budget; round += 1) {
    let largestIdx = -1;
    let largestLen = 0;
    for (let i = 0; i < working.length; i += 1) {
      const len = String(working[i].content || "").length;
      if (len > largestLen) {
        largestLen = len;
        largestIdx = i;
      }
    }
    if (largestIdx < 0 || largestLen < 64) break;
    const keep = Math.max(64, Math.floor(largestLen / 2));
    const text = String(working[largestIdx].content || "");
    // keep the tail: a long transcript's latest lines and a system prompt's
    // closing instructions are the parts that matter most
    working[largestIdx].content = `…${text.slice(text.length - keep)}`;
    turns = working;
    prompt = buildPrompt(active, turns);
  }
  if (prompt.length <= budget) {
    return { prompt, transcript: turns, contract: active, trimmed: true, before, stage: "trim-bodies" };
  }

  // 4. hard truncate: keep the tail (the live turn) and a slice of the head
  const tail = prompt.slice(prompt.length - Math.floor(budget * 0.75));
  const head = prompt.slice(0, budget - tail.length - 12);
  prompt = `${head}\n…[trimmed]…\n${tail}`.slice(0, budget);
  return { prompt, transcript: turns, contract: active, trimmed: true, before, stage: "hard-truncate" };
}

// ------------------------------------------------------------- SSE consumption

/**
 * Walk the MWAI SSE stream. Calls onEvent(kind, payload):
 *   "content" -> text delta
 *   "end"     -> the parsed final reply object
 *   "error"   -> { message, overLimit }
 * Returns { text, usage, responseId, final, errorFrame }.
 */
export async function consumeYiahoSSE(stream, onEvent = () => {}, signal = null) {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buffer = "";
  let text = "";
  let final = null;
  let errorFrame = null;

  const handleLine = (line) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let ev;
    try {
      ev = JSON.parse(payload);
    } catch {
      return;
    }
    if (!ev || typeof ev !== "object") return;

    if (ev.type === "live") {
      const piece = typeof ev.data === "string" ? ev.data : "";
      if (piece) {
        text += piece;
        onEvent("content", piece);
      }
      return;
    }
    if (ev.type === "error") {
      errorFrame = {
        message: typeof ev.data === "string" ? ev.data : "Yiaho rejected the request",
        overLimit: Boolean(ev.overLimit),
      };
      onEvent("error", errorFrame);
      return;
    }
    if (ev.type === "end") {
      try {
        const obj = typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data;
        if (obj && typeof obj === "object") {
          final = obj;
          if (typeof obj.reply === "string") text = obj.reply;
          if (obj.success === false) {
            errorFrame = { message: obj.message || "Yiaho rejected the request", overLimit: Boolean(obj.overLimit) };
          }
          onEvent("end", obj);
        }
      } catch {
        /* ignore malformed end frame */
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal?.aborted) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        handleLine(line);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* stream already closed */
    }
  }

  const usage = final?.usage || null;
  return {
    text: final?.reply ?? text,
    usage,
    responseId: final?.responseId || null,
    final,
    errorFrame,
  };
}

// ---------------------------------------------------------------- WAF session

/**
 * Process-wide session state. The WAF cookie (o2s-chl) + the MWAI session +
 * the rest nonce + the sticky chatId all belong to one gateway process; sharing
 * them keeps /v1/models and chat from fighting over the "new conversation" limit.
 */
const SESSION_STATE_KEY = "__xrouterYiahoSession";
function sessionState() {
  if (!globalThis[SESSION_STATE_KEY]) {
    globalThis[SESSION_STATE_KEY] = {
      cookies: new Map(),
      restNonce: null,
      sessionId: null,
      chatId: null,
      expiresAt: 0,
      pending: null,
    };
  }
  return globalThis[SESSION_STATE_KEY];
}

const SESSION_TTL_MS = 30 * 60 * 1000;

function cookieHeader(state) {
  return [...state.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
}

function absorbCookies(state, res) {
  for (const line of res.headers.getSetCookie?.() || []) {
    const [kv] = line.split(";");
    const i = kv.indexOf("=");
    if (i > 0) state.cookies.set(kv.slice(0, i), kv.slice(i + 1));
  }
}

function newChatId() {
  return crypto.randomUUID();
}

/**
 * Get (or mint) the anonymous MWAI session. Two POSTs on a cold process:
 *   1. start_session -> 307 + o2s-chl
 *   2. start_session with the cookie -> 200 { sessionId, restNonce }
 */
export async function ensureYiahoSession({ fetchImpl = proxyAwareFetch, proxyOptions = null, signal, log } = {}) {
  const state = sessionState();
  if (state.sessionId && state.restNonce && state.expiresAt > Date.now()) {
    return state;
  }
  if (state.pending) return state.pending;

  state.pending = (async () => {
    const baseHeaders = {
      "Content-Type": "application/json",
      "User-Agent": CLIENT_UA,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
      Origin: YIAHO_BASE,
      Referer: `${YIAHO_BASE}/`,
    };
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await fetchImpl(
        START_SESSION_URL,
        {
          method: "POST",
          redirect: "manual",
          headers: { ...baseHeaders, ...(state.cookies.size ? { Cookie: cookieHeader(state) } : {}) },
          body: "{}",
          signal,
        },
        proxyOptions
      );
      absorbCookies(state, res);
      if (res.status === 200) {
        const json = await res.json().catch(() => null);
        if (json?.sessionId && json?.restNonce) {
          state.sessionId = json.sessionId;
          state.restNonce = json.restNonce;
          state.expiresAt = Date.now() + SESSION_TTL_MS;
          if (!state.chatId) state.chatId = newChatId();
          log?.info?.("YIAHO-WEB", `session ${json.sessionId.slice(0, 8)}… nonce ${json.restNonce}`);
          return state;
        }
      }
      // 307 (WAF cookie handed out) or 503 (challenge): retry with the cookie jar.
    }
    throw new Error("yiaho session bootstrap failed (WAF cookie not accepted)");
  })();

  try {
    return await state.pending;
  } finally {
    state.pending = null;
  }
}

export function resetYiahoSession() {
  const state = sessionState();
  state.cookies.clear();
  state.restNonce = null;
  state.sessionId = null;
  state.expiresAt = 0;
  state.pending = null;
}

// ------------------------------------------------------------------ HTTP calls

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

const RATE_LIMIT_RE = /Trop de nouvelles conversations|Too many new conversations/i;
// The site counts NEW conversations per visitor window, not requests. Pausing
// between submits and retrying on the SAME chatId is what clears the 500
// (measured: second attempt after ~2.5s answers 200 with the same chatId).
const RATE_LIMIT_BACKOFF_MS = Number(process.env.YIAHO_RATE_LIMIT_BACKOFF_MS || 2500);
const SUBMIT_MIN_INTERVAL_MS = Number(process.env.YIAHO_SUBMIT_MIN_INTERVAL_MS || 1200);

async function waitForSubmitSlot() {
  const state = sessionState();
  const now = Date.now();
  const wait = Math.max(0, (state.lastSubmitAt || 0) + SUBMIT_MIN_INTERVAL_MS - now);
  state.lastSubmitAt = now + wait;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

/**
 * Read enough of an SSE body to tell a rate-limit error frame from a real
 * answer, then hand back a stream that replays what was read plus the rest.
 * The MWAI error frame arrives as the FIRST event with no live deltas before
 * it, so one event is enough to classify it.
 */
async function peekSseHead(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let buf = "";
  let done = false;
  while (!done) {
    const step = await reader.read();
    if (step.done) {
      done = true;
      break;
    }
    chunks.push(step.value);
    buf += decoder.decode(step.value, { stream: true });
    if (buf.includes("\n")) break;
  }
  const firstData = buf
    .split("\n")
    .map((l) => l.replace(/\r$/, ""))
    .find((l) => l.startsWith("data:"));
  let rateLimited = false;
  if (firstData) {
    try {
      const ev = JSON.parse(firstData.slice(5).trim());
      if (ev?.type === "error" && RATE_LIMIT_RE.test(String(ev.data || ""))) rateLimited = true;
    } catch {
      /* not JSON: treat as a normal frame */
    }
  }
  const replay = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      if (done) {
        controller.close();
        return;
      }
      (async () => {
        try {
          while (true) {
            const step = await reader.read();
            if (step.done) break;
            controller.enqueue(step.value);
          }
        } catch {
          /* upstream closed */
        }
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      })();
    },
  });
  return { rateLimited, stream: replay };
}

// ------------------------------------------------------------------- executor

export class YiahoWebExecutor extends BaseExecutor {
  constructor() {
    super("yiaho-web", { baseUrl: YIAHO_BASE, noAuth: true });
    this.noAuth = true;
  }

  /**
   * One MWAI submit. Returns the raw Response; the caller reads either JSON or
   * the SSE stream. Handles the two session failures that happen in practice:
   *   - 401 rest_forbidden / 503 -> the nonce or WAF cookie went stale: re-mint
   *   - 500 "Trop de nouvelles conversations" -> rotate the chatId and retry
   */
  async submit({ state, bot, prompt, stream, signal, proxyOptions, log }) {
    const headers = {
      "Content-Type": "application/json",
      "User-Agent": CLIENT_UA,
      Accept: stream ? "text/event-stream" : "application/json",
      "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
      Origin: YIAHO_BASE,
      Referer: `${YIAHO_BASE}${bot.page || "/"}`,
      "X-WP-Nonce": state.restNonce,
      Cookie: cookieHeader(state),
    };
    const payload = {
      botId: bot.botId,
      customId: null,
      session: state.sessionId,
      chatId: state.chatId,
      contextId: bot.contextId ?? null,
      messages: [],
      newMessage: prompt,
      newFileId: null,
      newFileIds: null,
      stream,
    };

    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // The site counts NEW conversations, not requests: opening a fresh chatId
      // is what triggers "Trop de nouvelles conversations". So a rate-limited
      // submit is retried on the SAME chatId after a pause (measured: second
      // attempt after ~2.5s answers 200), never by minting another id.
      await waitForSubmitSlot();
      const res = await proxyAwareFetch(
        SUBMIT_URL,
        { method: "POST", headers, body: JSON.stringify(payload), signal },
        proxyOptions
      );

      if (res.status === 401 || res.status === 403 || res.status === 503) {
        const text = await res.text().catch(() => "");
        lastErr = `HTTP ${res.status} ${text.slice(0, 200)}`;
        resetYiahoSession();
        const fresh = await ensureYiahoSession({ signal, log, proxyOptions });
        Object.assign(state, {
          cookies: fresh.cookies,
          restNonce: fresh.restNonce,
          sessionId: fresh.sessionId,
          chatId: fresh.chatId,
          expiresAt: fresh.expiresAt,
        });
        headers["X-WP-Nonce"] = state.restNonce;
        headers.Cookie = cookieHeader(state);
        payload.session = state.sessionId;
        payload.chatId = state.chatId;
        continue;
      }

      if (res.status === 500) {
        const text = await res.text().catch(() => "");
        if (RATE_LIMIT_RE.test(text)) {
          lastErr = text.slice(0, 200);
          await new Promise((r) => setTimeout(r, RATE_LIMIT_BACKOFF_MS * (attempt + 1)));
          continue;
        }
        lastErr = `HTTP 500 ${text.slice(0, 300)}`;
        break;
      }

      // The rate limit also arrives as a 200 text/event-stream whose FIRST event
      // is {"type":"error","data":"Trop de nouvelles conversations…"}. Peek one
      // event, back off, retry on the same chatId; otherwise hand the stream on.
      if ((res.headers.get("content-type") || "").includes("text/event-stream") && res.body) {
        const { rateLimited, stream } = await peekSseHead(res);
        if (rateLimited) {
          lastErr = "Trop de nouvelles conversations (SSE error frame)";
          await new Promise((r) => setTimeout(r, RATE_LIMIT_BACKOFF_MS * (attempt + 1)));
          continue;
        }
        const replayed = new Response(stream, { status: res.status, headers: res.headers });
        return { res: replayed, payload, headers, lastErr: null };
      }

      return { res, payload, headers, lastErr: null };
    }
    return { res: null, payload, headers, lastErr };
  }

  async execute({ model, body, stream, signal, log, proxyOptions = null }) {
    const bodyObj = body || {};
    const messages = Array.isArray(bodyObj.messages) ? bodyObj.messages : [];
    const bot = resolveYiahoBot(model);

    const toolChoice = resolveToolChoice(bodyObj);
    const toolMode = hasTools(bodyObj) && toolChoice !== "none";
    const toolPrompt = toolMode ? buildToolSystemPrompt(bodyObj.tools, { toolChoice }) : "";

    // chatCore injects the shared web-cookie tool contract for every provider
    // whose id ends in "-web"; drop that copy so the prompt carries exactly one.
    const baseMessages = stripInjectedToolContract(messages);
    let transcript = toolMode ? buildToolTranscript(baseMessages) : baseMessages;

    let activeContract = toolPrompt;
    const buildPrompt = (contract, turns) =>
      messagesToYiahoPrompt([...(contract ? [{ role: "system", content: contract }] : []), ...turns]);

    // Fit to the measured 8000-char input cap. Order of attack: shrink the tool
    // contract (compact -> minimal -> tiny), then drop oldest turns, then cut
    // the largest remaining bodies, and only as a last resort hard-truncate.
    const fit = fitYiahoPrompt({
      buildPrompt,
      transcript,
      contract: activeContract,
      tools: bodyObj.tools,
      toolChoice,
      toolMode,
      budget: YIAHO_WEB_CHAR_BUDGET,
    });
    transcript = fit.transcript;
    activeContract = fit.contract;
    const prompt = fit.prompt;
    if (fit.trimmed) {
      log?.info?.(
        "YIAHO-WEB",
        `prompt fitted: ${fit.before} -> ${prompt.length} chars (budget ${YIAHO_WEB_CHAR_BUDGET}${fit.stage ? `, stage ${fit.stage}` : ""})`
      );
    }

    let state;
    try {
      state = await ensureYiahoSession({ signal, log, proxyOptions });
    } catch (err) {
      return errorResult(502, `Yiaho error: ${err?.message || err}`, body, START_SESSION_URL, "yiaho_session_failed");
    }

    const clientModel = typeof model === "string" && model.trim() ? model.trim() : "yiaho-web";
    const id = `chatcmpl-yhw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const created = Math.floor(Date.now() / 1000);

    try {
      const { res, payload, headers, lastErr } = await this.submit({
        state,
        bot,
        prompt,
        stream: true,
        signal,
        proxyOptions,
        log,
      });
      if (!res) {
        return errorResult(502, `Yiaho error: ${lastErr || "submit failed"}`, body, SUBMIT_URL, "yiaho_submit_failed");
      }
      log?.info?.("YIAHO-WEB", `POST chats/submit · bot ${bot.botId} · prompt ${prompt.length} chars · tools ${toolMode}`);

      // Upstream answered JSON instead of SSE (an error envelope, or a non-stream reply).
      const ctype = res.headers.get("content-type") || "";
      if (!ctype.includes("text/event-stream")) {
        const text = await res.text().catch(() => "");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        if (!json) {
          return errorResult(502, `Yiaho error: HTTP ${res.status} ${text.slice(0, 200)}`, payload, SUBMIT_URL);
        }
        if (json.success === false) {
          return errorResult(429, `Yiaho: ${json.message || "rejected"}`, payload, SUBMIT_URL, "yiaho_refused");
        }
        return this.respond({
          id,
          created,
          model: clientModel,
          text: String(json.reply || ""),
          usage: json.usage || null,
          responseId: json.responseId || null,
          toolMode,
          tools: bodyObj.tools,
          stream,
          prompt,
          bot,
        });
      }

      if (stream !== false) {
        // Forward live deltas while buffering the text for the tool parse.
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
              const consumed = await consumeYiahoSSE(
                res.body,
                (kind, piece) => {
                  // In tool mode the answer is buffered: a call can only be
                  // classified once the whole reply is in.
                  if (kind === "content" && !toolMode) {
                    ensureRole();
                    chunk({ content: piece });
                  }
                },
                signal
              );

              if (consumed.errorFrame) {
                ensureRole();
                emit({
                  error: {
                    message: `Yiaho: ${consumed.errorFrame.message}`,
                    type: "upstream_error",
                    code: consumed.errorFrame.overLimit ? "yiaho_over_limit" : "yiaho_error",
                  },
                });
                close();
                return;
              }

              if (toolMode) {
                let parsed = parseToolCallReply(consumed.text, bodyObj.tools);
                if (parsed.calls.length === 0 && looksLikeUnexecutedIntent(consumed.text) && !signal?.aborted) {
                  parsed = await self.retryForToolCall({
                    state,
                    bot,
                    tools: bodyObj.tools,
                    parsed,
                    signal,
                    proxyOptions,
                    log,
                  });
                }
                const messageText = parsed.content || "";
                ensureRole();
                if (messageText) chunk({ content: messageText });
                if (parsed.calls.length > 0) {
                  emitToolCallChunks(chunk, ensureRole, parsed.calls);
                } else {
                  chunk({}, "stop");
                }
                close();
                return;
              }

              ensureRole();
              chunk({}, "stop");
              close();
            } catch (err) {
              log?.error?.("YIAHO-WEB", `stream failed: ${err?.message || err}`);
              try {
                ensureRole();
                emit({
                  error: {
                    message: `Yiaho error: ${err?.message || String(err)}`,
                    type: "upstream_error",
                    code: "yiaho_stream_error",
                  },
                });
                close();
              } catch {
                /* ignore */
              }
            }
          },
        });
        return {
          response: new Response(outStream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
          }),
          url: SUBMIT_URL,
          headers,
          transformedBody: payload,
        };
      }

      // Non-streaming: consume the SSE to the end, then answer JSON.
      const consumed = await consumeYiahoSSE(res.body, () => {}, signal);
      if (consumed.errorFrame) {
        return errorResult(502, `Yiaho: ${consumed.errorFrame.message}`, payload, SUBMIT_URL, "yiaho_error");
      }
      let finalText = consumed.text;
      if (toolMode) {
        let parsed = parseToolCallReply(finalText, bodyObj.tools);
        if (parsed.calls.length === 0 && looksLikeUnexecutedIntent(finalText) && !signal?.aborted) {
          const retried = await this.retryForToolCall({
            state,
            bot,
            tools: bodyObj.tools,
            parsed,
            signal,
            proxyOptions,
            log,
          });
          if (retried.calls.length > 0) finalText = retried.rawText ?? finalText;
          // retryForToolCall stores the raw retried reply so respond() can parse it again
        }
      }
      return this.respond({
        id,
        created,
        model: clientModel,
        text: finalText,
        usage: consumed.usage,
        responseId: consumed.responseId,
        toolMode,
        tools: bodyObj.tools,
        prompt,
        bot,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log?.error?.("YIAHO-WEB", `Execute failed: ${msg}`);
      if (err?.name === "AbortError" || signal?.aborted) {
        return errorResult(499, "Request cancelled", body);
      }
      return errorResult(502, `Yiaho error: ${msg}`, body, SUBMIT_URL);
    }
  }

  /**
   * One nudge on the same chat: the model said it would call a tool and stopped.
   * Returns the parsed reply (the retried one when it produced a call).
   */
  async retryForToolCall({ state, bot, tools, parsed, signal, proxyOptions, log }) {
    try {
      const nudge =
        "You wrote that you would use a tool but did not emit a tool call. " +
        'Emit the tool call NOW as a single <tool>{"name": "<tool_name>", "arguments": { ... }}</tool> block ' +
        "and nothing else. Do not explain.";
      const retry = await this.submit({
        state,
        bot,
        prompt: nudge,
        stream: true,
        signal,
        proxyOptions,
        log,
      });
      if (!retry.res) return parsed;
      const consumed = await consumeYiahoSSE(retry.res.body, () => {}, signal);
      if (consumed.errorFrame) return parsed;
      const retriedParsed = parseToolCallReply(consumed.text, tools);
      if (retriedParsed.calls.length > 0) return { ...retriedParsed, rawText: consumed.text };
      return parsed;
    } catch (err) {
      log?.warn?.("YIAHO-WEB", `intent retry failed: ${err?.message || err}`);
      return parsed;
    }
  }

  /** Shape the final OpenAI response (tool_calls when the reply carried a call). */
  respond({ id, created, model, text, usage, responseId, toolMode, tools, prompt, bot, state, signal, proxyOptions, log }) {
    const parsed = toolMode ? parseToolCallReply(text, tools) : { content: text, calls: [] };
    const usageOut = {
      prompt_tokens: usage?.prompt_tokens || estimateYiahoWebTokens(prompt),
      completion_tokens: usage?.completion_tokens || 0,
      total_tokens: usage?.total_tokens || 0,
    };
    if (parsed.calls.length > 0) {
      const response = buildToolCallResponse({
        id,
        model,
        messageText: parsed.content || null,
        calls: parsed.calls,
      });
      response.created = created;
      response.usage = usageOut;
      if (responseId) response.response_id = responseId;
      return {
        response: new Response(JSON.stringify(response), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
        url: SUBMIT_URL,
        headers: {},
        transformedBody: { botId: bot.botId },
      };
    }
    return {
      response: new Response(
        JSON.stringify({
          id,
          object: "chat.completion",
          created,
          model,
          choices: [{ index: 0, message: { role: "assistant", content: parsed.content ?? text }, finish_reason: "stop" }],
          usage: usageOut,
          ...(responseId ? { response_id: responseId } : {}),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      ),
      url: SUBMIT_URL,
      headers: {},
      transformedBody: { botId: bot.botId },
    };
  }
}
