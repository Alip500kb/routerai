import crypto from "node:crypto";
import { BaseExecutor } from "./base.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import {
  emitToolCallChunks,
  generateToolCallId,
  hasTools,
  parseToolCallReply,
  selectableTools,
} from "./webCookieToolBridge.js";
import { estimateInputTokens, estimateOutputTokens } from "../utils/usageTracking.js";

const ENDPOINT = "https://api.deepai.org/hacking_is_a_serious_crime";
const SIGNATURE_SALT = "hackers_become_a_little_stinkier_every_time_they_hack";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

function md5Reversed(value) {
  return crypto.createHash("md5").update(value).digest("hex").split("").reverse().join("");
}

function buildApiKey() {
  const randomDigits = String(Math.floor(10_000_000_000 + Math.random() * 89_999_999_999));
  const first = md5Reversed(BROWSER_UA + randomDigits + SIGNATURE_SALT);
  const second = md5Reversed(BROWSER_UA + first);
  const third = md5Reversed(BROWSER_UA + second);
  return `tryit-${randomDigits}-${third}`;
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

const TOOL_RESULT_MARKER = "<<TOOL_RESULT>>";

function TOOL_RESULT_LINE(text, name) {
  return `${TOOL_RESULT_MARKER} ${name || "tool"}: ${text} ${TOOL_RESULT_MARKER}`;
}

/**
 * The tool protocol for this endpoint, kept deliberately SHORT.
 *
 * Measured against the live upstream with a realistic 805-char agent system prompt
 * plus a two-tool catalogue: the shared buildToolInstructions() +
 * buildToolReminder() pair totals 1647 chars and the reply came back as prose in
 * 17 of 18 attempts across six models (qwen3.8-flash 1/3, everything else 0/3) —
 * the model answers "I'll use tool_call blocks" instead of emitting one. The same
 * layout with a 504-char protocol block called the tool 18/18. Size of the
 * instruction block is the variable, not its wording, and not the turn layout:
 * a 1767-char block failed 0/3 in every split (merged, separate turn, own turn).
 *
 * The rules below are the load-bearing subset of the long reminder: fence format,
 * "a code block is not executed", one call per turn, and the stop condition that
 * keeps the agent loop from re-calling a finished step.
 */
function buildCompactProtocol(body) {
  const { defs, mode, forced } = selectableTools(body);
  if (!defs.length) return "";
  const schema = JSON.stringify(defs.map((d) => ({ name: d.name, description: d.description, parameters: d.parameters })));
  const forcedLine = forced
    ? `\nCall "${forced}" now — the client set tool_choice to it. Answering in prose is a protocol violation.`
    : mode === "required"
      ? "\nCall one of these tools now — the client set tool_choice to require a tool."
      : "";
  return `[Tools available] Call one like this and nothing else:
\`\`\`tool_call
{"name": "execute_code", "arguments": {"code": "print(1)"}}
\`\`\`
A code block is NOT executed; only a tool_call block runs. Emit exactly one block, no prose. When a tool result says the step succeeded and the request is done, reply with the final answer instead.${forcedLine}

Tools:
${schema}`;
}

/**
 * Fold the request into DeepAI's chatHistory shape. A client that sent tools
 * gets the compact tool protocol written as its own trailing turn, and its
 * assistant tool_calls / tool results are flattened to prose, because the
 * upstream only understands user/assistant text.
 */
function buildChatHistory(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const toolMode = hasTools(body);
  const protocol = toolMode ? buildCompactProtocol(body) : "";
  const history = [];
  const systemParts = [];
  for (const message of messages) {
    if (message?.role === "tool") {
      const text = contentToText(message?.content);
      if (text) history.push({ role: "user", content: `${TOOL_RESULT_LINE(text, message.name)}\n\nThis is the result of the tool call you just made. If it answers the request, reply with the final answer in plain text and no tool_call block; call a tool again only if something is still missing.` });
      continue;
    }
    if (message?.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      const text = contentToText(message?.content);
      const blocks = message.tool_calls
        .map((tc) => `\`\`\`tool_call\n{"name": ${JSON.stringify(String(tc?.function?.name || ""))}, "arguments": ${tc?.function?.arguments || "{}"}}\n\`\`\``)
        .join("\n");
      history.push({ role: "assistant", content: text ? `${text}\n${blocks}` : blocks });
      continue;
    }
    const text = contentToText(message?.content);
    if (!text) continue;
    if (message.role === "system") {
      systemParts.push(text);
      continue;
    }
    if (message.role === "user" || message.role === "assistant") {
      history.push({ role: message.role, content: text });
    }
  }
  if (systemParts.length && history.length) {
    // The bulk of the agent's system prompt leads. It must NOT be merged with the
    // tool protocol: the protocol is only obeyed when it arrives as its own later
    // turn (measured - merged into the same turn as the task, 0/3 on every model).
    const first = history[0];
    history[0] = { ...first, content: `${systemParts.join("\n\n")}\n\n${first.content}` };
  } else if (systemParts.length) {
    history.push({ role: "user", content: systemParts.join("\n\n") });
  }
  if (protocol) {
    // A latest turn that is a tool result already ends with the stop condition; the
    // "call a tool NOW" protocol after it would ask for the same call twice.
    const lastIsToolResult = history[history.length - 1]?.content?.includes(TOOL_RESULT_MARKER);
    if (!lastIsToolResult) history.push({ role: "user", content: protocol });
  }
  if (!history.length) history.push({ role: "user", content: "Hello" });
  return history;
}

function usageOf(body, content, calls = []) {
  const outputLen = (content ? content.length : 0) +
    (calls?.length ? JSON.stringify(calls).length : 0);
  const promptTokens = estimateInputTokens(body);
  const completionTokens = estimateOutputTokens(outputLen);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    estimated: true,
  };
}

function chatId() {
  return `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
}

function streamResponse(text, model, id, options = {}) {
  const encoder = new TextEncoder();
  const created = Math.floor(Date.now() / 1000);
  const chunk = (payload) => encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
  const base = { id, object: "chat.completion.chunk", created, model };
  const { content, calls } = options.toolMode
    ? parseToolCallReply(text)
    : { content: text, calls: [] };
  const usage = usageOf(options.body, content, calls);
  const stream = new ReadableStream({
    start(controller) {
      const push = (delta, finishReason) =>
        controller.enqueue(chunk({
          ...base,
          choices: [{ index: 0, delta, ...(finishReason ? { finish_reason: finishReason } : {}) }],
          ...(finishReason ? { usage } : {}),
        }));
      let sentCalls = false;
      if (calls.length) {
        // In OpenAI protocol, when tool_calls are present, the initial content delta
        // is typically null or only preceding non-tool thought text.
        if (content) {
          push({ role: "assistant", content }, null);
        } else {
          push({ role: "assistant" }, null);
        }
        sentCalls = emitToolCallChunks(
          (delta, finishReason) => push(delta, finishReason),
          () => {},
          calls
        );
      } else {
        push({ role: "assistant", content }, null);
      }
      if (!sentCalls) push({}, "stop");
      // emitToolCallChunks already closed the stream with finish_reason
      // "tool_calls"; one [DONE] is the protocol.
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  });
}

function jsonResponse(text, model, id, options = {}) {
  const created = Math.floor(Date.now() / 1000);
  const { content, calls } = options.toolMode
    ? parseToolCallReply(text)
    : { content: text, calls: [] };
  const message = { role: "assistant", content: content || null };
  if (calls.length) {
    message.tool_calls = calls.map((call) => ({
      id: generateToolCallId(),
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
    }));
  }
  return new Response(
    JSON.stringify({
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{
        index: 0,
        message,
        finish_reason: calls.length ? "tool_calls" : "stop",
      }],
      usage: usageOf(options.body, content, calls),
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function errorResponse(status, message) {
  return new Response(
    JSON.stringify({ error: { message: message || `HTTP ${status}`, type: "upstream_error", code: `HTTP_${status}` } }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

export class DeepAIExecutor extends BaseExecutor {
  constructor() {
    super("deepai", { baseUrl: "https://api.deepai.org", noAuth: true });
  }

  buildUrl() {
    return ENDPOINT;
  }

  async execute({ model, body, stream, signal, proxyOptions = null }) {
    const headers = {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": BROWSER_UA,
      "api-key": buildApiKey(),
      Referer: "https://deepai.org/chat",
      Origin: "https://deepai.org",
      Accept: "*/*",
    };
    const form = new URLSearchParams({
      chat_style: "chat",
      model: model || body?.model || "standard",
      session_uuid: crypto.randomUUID(),
      chatHistory: JSON.stringify(buildChatHistory(body)),
    });
    const payload = form.toString();

    let response;
    try {
      response = await proxyAwareFetch(
        ENDPOINT,
        { method: "POST", headers, body: payload, signal },
        proxyOptions
      );
    } catch (error) {
      return {
        response: errorResponse(502, error?.message || "DeepAI connect failed"),
        url: ENDPOINT,
        headers,
        transformedBody: payload,
      };
    }

    const text = (await response.text()).trim();
    if (!response.ok) {
      return {
        response: errorResponse(response.status, text),
        url: ENDPOINT,
        headers,
        transformedBody: payload,
      };
    }

    const id = chatId();
    const toolMode = hasTools(body);
    return {
      response: stream
        ? streamResponse(text, model, id, { toolMode, body })
        : jsonResponse(text, model, id, { toolMode, body }),
      url: ENDPOINT,
      headers,
      transformedBody: payload,
    };
  }
}
