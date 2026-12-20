// Universal tool calling bridge for Web Cookie providers (DeepSeek Web, ChatGPT Web, Claude Web, etc.)
// Upgraded with DSML support, <tool> contract with nonce binding, and tolerant argument parsing.

import {
  serializeToolsToPrompt,
  parseToolCallsFromText,
  prepareToolMessages as prepareSharedToolMessages,
} from "../translator/webTools.js";
import { parseDsmlToolCalls, hasDsmlToolCalls } from "../utils/dsmlToolCalls.js";

const TOOL_CALL_MARKER = "<<TOOL_CALL>>";
const TOOL_RESULT_MARKER = "<<TOOL_RESULT>>";

// Marker that identifies the tool contract injected by chatCore's web-cookie
// bridge (open-sse/translator/webTools.js). The executors build their own
// prompt from the raw messages, so that injected copy must be dropped first or
// every request ships the whole contract twice.
const TOOL_CONTRACT_MARKER = "The client application provides tools beyond your built-in ones.";
const TOOL_REMINDER_RE = /\s*\[Client protocol reminder:[\s\S]*?\]\s*$/;

export function hasTools(body) {
  return Array.isArray(body?.tools) && body.tools.length > 0;
}

export function formatToolDefinitions(tools) {
  return serializeToolsToPrompt(tools);
}

/**
 * Normalize OpenAI `tool_choice` into the two shapes the text bridge cares
 * about: "none" (do not advertise tools), "required" (must call one) or a
 * specific tool name to force.
 */
export function resolveToolChoice(body) {
  const tc = body?.tool_choice;
  if (typeof tc === "string") {
    const v = tc.toLowerCase();
    if (v === "none") return "none";
    if (v === "required" || v === "any") return "required";
    return "auto";
  }
  if (tc && typeof tc === "object") {
    if (tc.type === "none") return "none";
    if (tc.type === "any" || tc.type === "required") return "required";
    const name = tc.function?.name || tc.name;
    if (typeof name === "string" && name.trim()) return { name: name.trim() };
  }
  return "auto";
}

export function buildToolSystemPrompt(tools, options = {}) {
  const base = serializeToolsToPrompt(tools, { detail: options?.detail });
  if (!base) return "";

  const extra = [];
  const choice = options?.toolChoice;
  if (choice === "required") {
    extra.push(
      "IMPORTANT: you MUST call at least one of the client tools in your next reply. " +
        "Reply with the <tool> block only, with no other text."
    );
  } else if (choice && typeof choice === "object" && choice.name) {
    extra.push(
      `IMPORTANT: you MUST call the client tool "${choice.name}" in your next reply. ` +
        "Reply with the <tool> block only, with no other text."
    );
  }

  return extra.length > 0 ? `${base}\n\n${extra.join("\n")}` : base;
}

export function prepareToolMessages(bodyObj, messages) {
  return prepareSharedToolMessages(bodyObj, messages);
}

function extractText(content) {
  if (Array.isArray(content)) {
    return content
      .filter((c) => c?.type === "text" || typeof c?.text === "string")
      .map((c) => String(c.text || ""))
      .join("\n");
  }
  return typeof content === "string" ? content : "";
}

/**
 * Remove the tool contract that chatCore injects for web-cookie providers
 * (a trailing system message plus a reminder appended to the last user turn),
 * so the executor can emit exactly one canonical contract at the top of the
 * prompt instead of two competing copies.
 */
export function stripInjectedToolContract(messages) {
  if (!Array.isArray(messages)) return messages;
  const out = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;

    if (m.role === "system" || m.role === "developer") {
      const text = extractText(m.content);
      if (text.includes(TOOL_CONTRACT_MARKER)) continue;
      out.push(m);
      continue;
    }

    if (m.role === "user") {
      if (typeof m.content === "string" && TOOL_REMINDER_RE.test(m.content)) {
        out.push({ ...m, content: m.content.replace(TOOL_REMINDER_RE, "") });
        continue;
      }
      if (Array.isArray(m.content)) {
        const parts = m.content.filter(
          (c) => !(c && typeof c.text === "string" && c.text.includes("[Client protocol reminder:"))
        );
        if (parts.length !== m.content.length) {
          out.push({ ...m, content: parts });
          continue;
        }
      }
    }

    out.push(m);
  }
  return out;
}

/**
 * Flatten an OpenAI chat history into a single ordered transcript the web
 * backend can reason over. Assistant `tool_calls` become the same
 * `<tool>{"name":…,"arguments":…}</tool>` lines the model is asked to emit, and
 * `tool` results become `Tool Result (name)` entries — both kept **in place**
 * so multi-turn agent loops keep their real chronology.
 */
export function buildToolTranscript(messages) {
  const out = [];
  const callNameById = new Map();

  for (const m of messages || []) {
    if (!m || typeof m !== "object") continue;

    if (m.role === "system" || m.role === "developer") {
      const text = extractText(m.content).trim();
      if (text) out.push({ role: "system", content: text });
      continue;
    }

    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const text = extractText(m.content).trim();
      if (text) out.push({ role: "assistant", content: text });
      for (const tc of m.tool_calls) {
        const fn = tc?.function || {};
        const callId = tc?.id;
        const name = fn.name || "";
        if (callId && name) callNameById.set(callId, name);
        if (!name) continue;

        let argText = fn.arguments;
        if (typeof argText === "string") {
          // Keep the argument JSON verbatim when it parses, otherwise quote it
          // so the transcript stays well-formed.
          try {
            JSON.parse(argText);
          } catch {
            argText = JSON.stringify(argText);
          }
        } else {
          try {
            argText = JSON.stringify(argText ?? {});
          } catch {
            argText = "{}";
          }
        }
        out.push({
          role: "assistant",
          content: `<tool>{"name":${JSON.stringify(name)},"arguments":${argText || "{}"}}</tool>`,
        });
      }
      continue;
    }

    if (m.role === "tool") {
      const text = extractText(m.content).trim();
      const name = (m.tool_call_id && callNameById.get(m.tool_call_id)) || m.name || "tool";
      out.push({ role: "tool", content: text, name });
      continue;
    }

    out.push({ role: m.role, content: extractText(m.content) });
  }
  return out;
}

/**
 * Legacy helper kept for callers that only need the non-text turns.
 */
export function renderSpecialMessages(messages) {
  return buildToolTranscript(messages).filter((t) => t.role === "tool" || /<tool>/.test(t.content || ""));
}

function safeJsonParse(value) {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

/**
 * Robust tool call parser across multiple dialects:
 * 1. DSML (<｜DSML｜:ToolName>)
 * 2. <tool>{"name": "...", "arguments": {...}}</tool>
 * 3. <tool_call>...</tool_call>
 * 4. Legacy <<TOOL_CALL>>
 */
export function parseToolCallReply(text, requestedTools = null) {
  const raw = String(text || "");

  // 1. Try DSML tool calls
  if (hasDsmlToolCalls(raw)) {
    const dsml = parseDsmlToolCalls(raw);
    if (dsml.toolCalls && dsml.toolCalls.length > 0) {
      const calls = dsml.toolCalls.map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        arguments: safeJsonParse(tc.function.arguments),
      }));
      return { content: dsml.content, calls };
    }
  }

  // 2. Try <tool> and <tool_call> blocks
  if (raw.includes("<tool>") || raw.includes("<tool_call")) {
    const parsed = parseToolCallsFromText(raw, "call", requestedTools);
    if (parsed.toolCalls && parsed.toolCalls.length > 0) {
      const calls = parsed.toolCalls.map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        arguments: safeJsonParse(tc.function.arguments),
      }));
      return { content: parsed.content, calls };
    }
  }

  // 3. Fallback to <<TOOL_CALL>> marker or code-fenced JSON
  const markerParts = raw.split(TOOL_CALL_MARKER);
  if (markerParts.length >= 3) {
    const calls = [];
    for (let i = 1; i < markerParts.length; i += 2) {
      try {
        const obj = JSON.parse(markerParts[i].trim());
        if (obj && obj.name) {
          calls.push({
            name: obj.name,
            arguments: obj.arguments ?? obj.args ?? {},
          });
        }
      } catch {}
    }
    if (calls.length > 0) {
      const content = markerParts.filter((_, i) => i % 2 === 0).join("").trim();
      return { content, calls };
    }
  }

  return { content: raw, calls: [] };
}

export function generateToolCallId() {
  return `call_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function emitToolCallChunks(chunkFn, ensureRoleFn, calls) {
  if (!calls || calls.length === 0) return false;
  ensureRoleFn();
  calls.forEach((call, index) => {
    const id = call.id || generateToolCallId();
    const args = JSON.stringify(call.arguments ?? {});
    chunkFn({
      tool_calls: [
        {
          index,
          id,
          type: "function",
          function: { name: call.name, arguments: args },
        },
      ],
    });
  });
  chunkFn({}, "tool_calls");
  return true;
}

export function buildToolCallResponse({ id, model, messageText, calls, reasoningContent }) {
  const message = {
    role: "assistant",
    content: messageText || null,
    tool_calls: calls.map((call) => ({
      id: call.id || generateToolCallId(),
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
    })),
  };
  if (reasoningContent) message.reasoning_content = reasoningContent;
  return {
    id: id || `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}
