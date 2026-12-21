// Universal tool calling bridge for Web Cookie providers (DeepSeek Web, ChatGPT Web, Claude Web, etc.)
// Upgraded with DSML support, <tool> contract with nonce binding, and tolerant argument parsing.

import {
  serializeToolsToPrompt,
  parseToolCallsFromText,
  prepareToolMessages as prepareSharedToolMessages,
} from "../translator/webTools.js";
import { parseDsmlToolCalls, hasDsmlToolCalls } from "../utils/dsmlToolCalls.js";

// ---------------------------------------------------------------------------
// Tolerant parsing primitives (shared by every dialect below)
// ---------------------------------------------------------------------------

const RESERVED_KEYS = new Set([
  "name", "tool", "tool_name", "type", "id", "call", "function",
  "arguments", "parameters", "args", "input",
]);

/** Escape raw control chars that appear INSIDE a JSON string value.
 *  Multi-line code is the common case: the model writes real newlines inside
 *  "code": "…" and the whole payload stops being JSON. */
function escapeControlCharsInStrings(text) {
  const s = String(text ?? "");
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (escaped) { out += ch; escaped = false; continue; }
    if (ch === "\\") { out += ch; if (inString) escaped = true; continue; }
    if (ch === '"') { inString = !inString; out += ch; continue; }
    if (inString) {
      const code = ch.charCodeAt(0);
      if (ch === "\n") { out += "\\n"; continue; }
      if (ch === "\r") { out += "\\r"; continue; }
      if (ch === "\t") { out += "\\t"; continue; }
      if (code < 0x20) { out += `\\u${code.toString(16).padStart(4, "0")}`; continue; }
    }
    out += ch;
  }
  return out;
}

/** Recover `"key": "value"` pairs when the value contains unescaped quotes.
 *  Anchored on the key; only string values are salvaged. */
function salvageStringArgs(text) {
  const s = String(text ?? "");
  const out = {};
  const keyRe = /"([A-Za-z_][A-Za-z0-9_-]*)"\s*:\s*"/g;
  let m;
  while ((m = keyRe.exec(s)) !== null) {
    const key = m[1];
    if (key === "name" || key === "tool" || key === "tool_name" || key === "arguments") continue;
    const start = m.index + m[0].length;
    let depth = 0;
    let end = -1;
    for (let i = start; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === "\\") { i += 1; continue; }
      if (ch === "{" || ch === "[") depth += 1;
      else if (ch === "}" || ch === "]") {
        if (depth > 0) { depth -= 1; continue; }
        end = i;
        break;
      } else if (ch === '"' && depth === 0) {
        const rest = s.slice(i + 1).match(/^\s*([,}])/);
        if (rest) { end = i; break; }
      }
    }
    if (end === -1) continue;
    let raw = s.slice(start, end);
    raw = raw.replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\\\/g, "\\");
    out[key] = raw;
    keyRe.lastIndex = end;
  }
  return out;
}

/** Tolerant JSON: control chars, trailing commas, single quotes, Python
 *  literals, and unescaped quotes inside string values. */
export function tolerantJsonParse(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch {}
  const escaped = escapeControlCharsInStrings(trimmed);
  if (escaped !== trimmed) {
    try { return JSON.parse(escaped); } catch {}
  }
  const noTrailing = escaped.replace(/,(?=\s*[}\]])/g, "");
  try { return JSON.parse(noTrailing); } catch {}
  const jsonish = noTrailing
    .replace(/\bNone\b/g, "null")
    .replace(/\bTrue\b/g, "true")
    .replace(/\bFalse\b/g, "false")
    .replace(/'/g, '"');
  try { return JSON.parse(jsonish); } catch {}
  const nameMatch = noTrailing.match(/"(?:name|tool|tool_name)"\s*:\s*"([^"]+)"/);
  if (!nameMatch) return null;
  const salvaged = salvageStringArgs(noTrailing);
  if (salvaged && Object.keys(salvaged).length) return { name: nameMatch[1], arguments: salvaged };
  return null;
}

const ARG_WRAPPER_KEYS = ["arguments", "args", "parameters", "params", "input"];

/**
 * Unwrap nested argument envelopes the model sometimes adds:
 *   {"name":"execute_code","arguments":{"arguments":{"code":"…"}}}
 *   {"name":"tool_call","arguments":{"arguments":{"calls":[…]}}}
 * and the string-wrapped form `arguments: "{\"arguments\":{…}}"`.
 * Stops when the object is not a single-key wrapper.
 */
function unwrapArgEnvelopes(args, depth = 0) {
  if (depth > 3 || !args || typeof args !== "object" || Array.isArray(args)) return args;
  if (typeof args === "string") {
    const parsed = tolerantJsonParse(args);
    if (!parsed || typeof parsed !== "object") return args;
    return unwrapArgEnvelopes(parsed, depth + 1);
  }
  const keys = Object.keys(args);
  if (keys.length === 1 && ARG_WRAPPER_KEYS.includes(keys[0])) {
    const inner = args[keys[0]];
    if (typeof inner === "string") {
      const parsed = tolerantJsonParse(inner);
      if (parsed && typeof parsed === "object") return unwrapArgEnvelopes(parsed, depth + 1);
    } else if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      return unwrapArgEnvelopes(inner, depth + 1);
    }
  }
  return args;
}

function parseCallObject(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  let name = obj.name ?? obj.tool ?? obj.tool_name ?? obj.function;
  if (name && typeof name === "object") name = name.name;
  if (typeof name !== "string" || !name.trim()) return null;
  name = name.trim();
  let args = obj.arguments ?? obj.args ?? obj.parameters ?? obj.input ?? null;
  if (args == null && obj.function && typeof obj.function === "object") args = obj.function.arguments;
  if (typeof args === "string") {
    const parsed = tolerantJsonParse(args);
    args = parsed && typeof parsed === "object" ? parsed : {};
  }
  args = unwrapArgEnvelopes(args);
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    args = {};
    for (const [k, v] of Object.entries(obj)) if (!RESERVED_KEYS.has(k)) args[k] = v;
  }
  return { name, arguments: args };
}

/** Every balanced `{...}` block in text, at any nesting depth (string-aware). */
function scanJsonObjects(text) {
  const out = [];
  const s = String(text ?? "");
  for (let start = 0; start < s.length; start += 1) {
    if (s[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < s.length; i += 1) {
      const ch = s[i];
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { if (inString) escaped = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) { out.push(s.slice(start, i + 1)); start = i; break; }
      }
    }
  }
  return out;
}

const normName = (v) => String(v).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

/** Argument names a declared schema accepts, flattened. */
function declaredArgNames(schema) {
  const names = new Set();
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 6) return;
    if (node.properties && typeof node.properties === "object") {
      for (const key of Object.keys(node.properties)) names.add(key);
    }
    for (const key of ["items", "anyOf", "oneOf", "allOf"]) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach((c) => visit(c, depth + 1));
      else visit(child, depth + 1);
    }
  };
  visit(schema, 0);
  return names;
}

/** name -> schema, from whatever catalogue shape the request carried. */
function catalogueOf(tools) {
  const out = new Map();
  for (const t of Array.isArray(tools) ? tools : []) {
    const fn = (t && typeof t === "object" && t.function && typeof t.function === "object") ? t.function : t;
    if (fn && typeof fn.name === "string" && fn.name.trim()) {
      out.set(fn.name.trim(), fn.parameters || fn.input_schema || {});
    }
  }
  return out;
}

const looseName = (v) => String(v).toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Map a spoken name onto a declared one.
 *
 * Exact, then separator-insensitive (`readFile` -> `read_file`), then a unique
 * containment (`_files` -> `search_files`, a real truncation this model makes).
 * An ambiguous guess is dropped: the client would dispatch the wrong tool.
 */
function resolveDeclaredName(name, catalogue) {
  if (!catalogue.size) return name;
  if (catalogue.has(name)) return name;
  const loose = looseName(name);
  if (!loose) return null;
  for (const declared of catalogue.keys()) if (looseName(declared) === loose) return declared;
  const target = normName(name);
  if (loose.length >= 4) {
    const hits = [...catalogue.keys()].filter((declared) => {
      const d = normName(declared);
      const dl = looseName(declared);
      return d.endsWith(`_${target}`) || d.startsWith(`${target}_`) || d.includes(target) || target.includes(d) ||
        dl.endsWith(loose) || dl.startsWith(loose) || dl.includes(loose);
    });
    if (hits.length === 1) return hits[0];
  }
  return null;
}

/**
 * Argument key types declared for a tool: Map<toolName, Map<key, typeKind>>.
 * `typeKind` is "string" | "object" | "array" | "number" | "boolean" | "any".
 *
 * The web model does not respect JSON types: it writes `string="true"` on an
 * array parameter and drops the attribute on a string one. The client tool
 * validates its own schema (Hermes rejects `content` when it is not a string,
 * Claude Code rejects a `tasks` string where an array is declared), so the
 * value is coerced to the DECLARED type here, in both directions.
 */
function argTypesByTool(tools) {
  const map = new Map();
  for (const t of Array.isArray(tools) ? tools : []) {
    const fn = (t && typeof t === "object" && t.function && typeof t.function === "object") ? t.function : t;
    const name = fn?.name;
    const props = fn?.parameters?.properties || fn?.input_schema?.properties;
    if (typeof name !== "string" || !props || typeof props !== "object") continue;
    const keys = new Map();
    for (const [k, def] of Object.entries(props)) {
      const ty = def?.type;
      const kind = typeof ty === "string"
        ? ty
        : Array.isArray(ty)
          ? (ty.find((x) => x !== "null") || "any")
          : (def?.properties ? "object" : def?.items ? "array" : "any");
      keys.set(k, kind);
    }
    if (keys.size) map.set(name, keys);
  }
  return map;
}

function coerceArgsForSchema(name, args, typesByTool) {
  const types = typesByTool.get(name);
  if (!types || !args || typeof args !== "object" || Array.isArray(args)) return args;
  const out = { ...args };
  for (const [k, kind] of types) {
    const v = out[k];
    if (v === undefined || v === null) continue;
    if (kind === "string") {
      if (typeof v !== "string") {
        try { out[k] = JSON.stringify(v); } catch { out[k] = String(v); }
      }
    } else if (kind === "array" || kind === "object") {
      if (typeof v === "string") {
        const parsed = tolerantJsonParse(v);
        if (parsed !== null && typeof parsed === "object") out[k] = parsed;
      }
    } else if (kind === "number" && typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) {
      out[k] = Number(v);
    } else if (kind === "boolean" && typeof v === "string" && /^(true|false)$/i.test(v.trim())) {
      out[k] = v.trim().toLowerCase() === "true";
    }
  }
  return out;
}

const FW_RE = "[｜|]+";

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

// ---------------------------------------------------------------------------
// Reply parsing — every dialect the model has been seen to emit
//
// The model is a DeepSeek chat model, so when the injected <tool> protocol is
// not followed to the letter it falls back to its own template: DSML
// (<｜DSML｜ invoke name="…">). A reply can also be truncated mid-block, mix two
// dialects, carry a multi-line program with raw newlines inside a string, or
// nest objects several levels deep (delegate_task.tasks[].output_schema).
//
// The rule that matters: NOTHING that looks like tool markup may survive into
// `content`. A bound call and a malformed sibling block arrive in the same
// reply; dropping only the bound one is exactly how parameter values (a tasks
// array, a code snippet) end up rendered to the user as chat text.
// ---------------------------------------------------------------------------

const ANSWER_TAG_RE = /<answer>([\s\S]*?)<\/answer>/i;

const DSML_INVOKE_RE = new RegExp(
  String.raw`<[^<>]{0,80}DSML[^<>]{0,80}invoke[^<>]{0,200}?name\s*=\s*["']([^"']+)["'][^<>]*>([\s\S]*?)<\/[^<>]{0,80}DSML[^<>]{0,80}invoke>`,
  "gi"
);
const DSML_PARAM_RE = new RegExp(
  String.raw`<[^<>]{0,80}DSML[^<>]{0,80}parameter[^<>]{0,200}?name\s*=\s*["']([^"']+)["'][^<>]*>([\s\S]*?)<\/[^<>]{0,80}DSML[^<>]{0,80}parameter>`,
  "gi"
);
const DSML_PARAM_LOOSE_RE = new RegExp(
  String.raw`<[^<>]{0,80}DSML[^<>]{0,80}parameter[^<>]{0,200}?name\s*=\s*["']([^"']+)["'][^<>]*>([\s\S]*?)(?=<\/?[^<>]{0,80}DSML[^<>]{0,80}(?:parameter|invoke|calls)|$)`,
  "gi"
);
const DSML_BLOCK_RE = new RegExp(
  String.raw`<[^<>]{0,80}DSML[^<>]{0,80}calls?\b[^<>]*>[\s\S]*?(?:<\/[^<>]{0,80}DSML[^<>]{0,80}calls?>|$)`,
  "gi"
);
const DSML_LOOSE_INVOKE_RE = new RegExp(
  String.raw`<[^<>]{0,80}DSML[^<>]{0,80}invoke[^<>]{0,200}?name\s*=\s*["']([^"']+)["'][^<>]*>([\s\S]*?)(?=<\/?[^<>]{0,80}DSML[^<>]{0,80}(?:invoke|calls?)|$)`,
  "gi"
);
const DSML_LEFTOVER_RE = new RegExp(String.raw`<\/?[^<>]{0,80}(?:DSML|tool▁|function▁)[^<>]{0,80}>`, "gi");
const DSML_ANY_RE = new RegExp(String.raw`<[^<>]{0,80}DSML[^<>]{0,80}`, "i");

// DeepSeek-V3/R1 template in its non-DSML spelling.
const DEEPSEEK_BLOCK_RE = /<｜tool▁calls▁begin｜>([\s\S]*?)<｜tool▁calls▁end｜>/g;
const DEEPSEEK_ITEM_RE =
  /<｜function▁invoke▁begin｜>\s*<｜function▁invoke▁name｜>([^<]+)<｜function▁invoke▁arguments｜>([\s\S]*?)<｜function▁invoke▁end｜>/g;

// Anthropic-style XML spoken by several mid-size models.
const INVOKE_XML_RE = /<invoke\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/invoke>/gi;
const INVOKE_PARAM_RE = /<parameter\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/parameter>/gi;
const ANTML_INVOKE_RE = /<antml:invoke\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/antml:invoke>/gi;
const TOOL_USE_XML_RE = /<tool_use\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/tool_use>/gi;
const FUNCTION_TAG_RE = /<function\s*=\s*["']?([A-Za-z_][\w.-]*)["']?\s*>([\s\S]*?)<\/function>/gi;
const TOOL_CALL_TAG_RE = /<tool_call\b[^>]*>\s*([\s\S]*?)\s*<\/tool_call>/gi;
const TOOL_TAG_RE = /<tool>\s*([\s\S]*?)\s*<\/tool>/gi;
const OPENCODE_TOOL_RE = /(?:^|\n)\s*(?:assistant\s+)?to\s*=\s*([A-Za-z_][\w.-]*)\s*(\{[\s\S]*?\})\s*(?:\n|$)/g;
const MISTRAL_TOOL_RE = /\[TOOL_CALLS\]\s*(\[[\s\S]*?\])/g;
const FENCE_RE = /```(?:json|tool_call|tool)?\s*([\s\S]*?)```/gi;

function attrsOf(attrText) {
  const out = {};
  const s = String(attrText || "");
  for (const m of s.matchAll(/([^\s=<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
    out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return out;
}

function openingAttrs(tag) {
  const gt = String(tag || "").indexOf(">");
  const inner = gt >= 0 ? String(tag).slice(0, gt + 1) : String(tag || "");
  const m = inner.match(/^<[^<>]*/);
  return attrsOf(m ? m[0] : inner);
}

/** Decode one or more CDATA sections, including the split `]]>` escape. */
function extractCdata(raw) {
  const s = String(raw ?? "");
  if (!s.includes("<![CDATA[")) return s;
  const parts = [];
  let i = 0;
  let found = false;
  while (i < s.length) {
    const start = s.indexOf("<![CDATA[", i);
    if (start === -1) {
      if (found) parts.push(s.slice(i));
      break;
    }
    if (!found && s.slice(0, start).trim()) return s;
    if (start > i) parts.push(s.slice(i, start));
    found = true;
    const end = s.indexOf("]]>", start + 9);
    if (end === -1) {
      parts.push(s.slice(start + 9));
      break;
    }
    parts.push(s.slice(start + 9, end));
    i = end + 3;
  }
  return found ? parts.join("") : s;
}

function autoType(val) {
  const v = String(val ?? "").trim();
  if (v === "") return "";
  const low = v.toLowerCase();
  if (low === "true") return true;
  if (low === "false") return false;
  if (low === "null" || low === "none") return null;
  if (/^-?\d+$/.test(v)) return Number(v);
  if (/^-?\d*\.\d+$/.test(v)) return Number(v);
  return v;
}

/** One `<parameter>` / `<parameter name="x">` value, honoring string="true". */
function paramValue(attrs, raw) {
  const text = extractCdata(String(raw ?? "").trim());
  if (String(attrs?.string || "").toLowerCase() === "true") return text;
  const parsed = tolerantJsonParse(text);
  if (parsed !== null && typeof parsed === "object") return parsed;
  return autoType(text);
}

/** DSML parameter children of an invoke body -> argument object. */
function dsmlParams(inner) {
  const body = String(inner ?? "");
  const args = {};
  let found = false;
  for (const m of body.matchAll(DSML_PARAM_RE)) {
    const attrs = openingAttrs(m[0]);
    const key = (attrs.name || m[1] || "").trim();
    if (!key) continue;
    args[key] = paramValue(attrs, m[2]);
    found = true;
  }
  if (!found) {
    for (const m of body.matchAll(DSML_PARAM_LOOSE_RE)) {
      const attrs = openingAttrs(m[0]);
      const key = (attrs.name || m[1] || "").trim();
      if (!key) continue;
      args[key] = paramValue(attrs, m[2]);
      found = true;
    }
  }
  return found ? args : null;
}

function xmlParams(inner) {
  const args = {};
  let found = false;
  for (const m of String(inner ?? "").matchAll(INVOKE_PARAM_RE)) {
    const attrs = openingAttrs(m[0]);
    const key = (attrs.name || m[1] || "").trim();
    if (!key) continue;
    args[key] = paramValue(attrs, m[2]);
    found = true;
  }
  return found ? args : null;
}

/**
 * Every marker family we know how to read, as { calls, spans }.
 * `spans` are exact substrings to delete from the visible answer.
 */
function collectFamilies(raw, catalogue) {
  const families = [];

  // 1. DeepSeek DSML control tokens — the shape this model falls back to.
  {
    const calls = [];
    const spans = [];
    for (const m of raw.matchAll(DSML_INVOKE_RE)) {
      const name = (m[1] || "").trim();
      if (!name) continue;
      const args = dsmlParams(m[2]) ?? parseCallObject(tolerantJsonParse(m[2].trim()))?.arguments ?? {};
      calls.push({ name, arguments: args });
      spans.push(m[0]);
    }
    if (!calls.length) {
      for (const m of raw.matchAll(DSML_LOOSE_INVOKE_RE)) {
        const name = (m[1] || "").trim();
        if (!name) continue;
        calls.push({ name, arguments: dsmlParams(m[2]) ?? {} });
        spans.push(m[0]);
      }
    }
    if (calls.length) {
      for (const block of raw.matchAll(DSML_BLOCK_RE)) {
        if (!spans.some((s) => s.includes(block[0]))) spans.push(block[0]);
      }
      families.push({ calls, spans });
    }
  }

  // 2. DeepSeek-V3 template (non-DSML spelling).
  {
    const calls = [];
    const spans = [];
    for (const outer of raw.matchAll(DEEPSEEK_BLOCK_RE)) {
      spans.push(outer[0]);
      for (const inner of outer[1].matchAll(DEEPSEEK_ITEM_RE)) {
        const parsed = parseCallObject(tolerantJsonParse(inner[2]) ?? {});
        const name = inner[1].trim() || parsed?.name;
        if (!name) continue;
        calls.push({ name, arguments: parsed?.arguments ?? {} });
      }
    }
    if (calls.length) families.push({ calls, spans });
  }

  // 3. The injected <tool>{"name":…,"arguments":…}</tool> protocol.
  {
    const calls = [];
    const spans = [];
    for (const m of raw.matchAll(TOOL_TAG_RE)) {
      const obj = parseCallObject(tolerantJsonParse(m[1]));
      if (!obj) continue;
      calls.push(obj);
      spans.push(m[0]);
    }
    if (calls.length) families.push({ calls, spans });
  }

  // 4. Legacy <<TOOL_CALL>> {json} <<TOOL_CALL>> marker.
  {
    const parts = raw.split(TOOL_CALL_MARKER);
    const calls = [];
    const spans = [];
    for (let i = 1; i < parts.length; i += 2) {
      const cand = parts[i];
      spans.push(`${TOOL_CALL_MARKER}${cand}${TOOL_CALL_MARKER}`);
      const obj = parseCallObject(tolerantJsonParse(cand.trim()));
      if (obj) calls.push(obj);
    }
    if (calls.length) families.push({ calls, spans });
  }

  // 5. Fenced blocks (```json / ```tool_call / bare ```).
  {
    const calls = [];
    const spans = [];
    for (const m of raw.matchAll(FENCE_RE)) {
      const obj = parseCallObject(tolerantJsonParse(m[1].trim()));
      if (!obj) continue;
      if (catalogue.size && !resolveDeclaredName(obj.name, catalogue)) continue;
      calls.push(obj);
      spans.push(m[0]);
    }
    if (calls.length) families.push({ calls, spans });
  }

  // 6. <tool_call>{...}</tool_call>
  {
    const calls = [];
    const spans = [];
    for (const m of raw.matchAll(TOOL_CALL_TAG_RE)) {
      const obj = parseCallObject(tolerantJsonParse(m[1]));
      if (!obj) continue;
      calls.push(obj);
      spans.push(m[0]);
    }
    if (calls.length) families.push({ calls, spans });
  }

  // 7. Anthropic <invoke>/<tool_use>, plain and antml: namespaced.
  for (const RE of [INVOKE_XML_RE, ANTML_INVOKE_RE, TOOL_USE_XML_RE]) {
    const calls = [];
    const spans = [];
    for (const m of raw.matchAll(RE)) {
      const name = (m[1] || "").trim();
      if (!name) continue;
      const args = xmlParams(m[2]) ?? parseCallObject(tolerantJsonParse(m[2].trim()))?.arguments ?? {};
      calls.push({ name, arguments: args });
      spans.push(m[0]);
    }
    if (calls.length) families.push({ calls, spans });
  }

  // 8. Trainer shorthand <function=name>{...}</function>
  {
    const calls = [];
    const spans = [];
    for (const m of raw.matchAll(FUNCTION_TAG_RE)) {
      const obj = parseCallObject(tolerantJsonParse(m[2].trim()));
      calls.push({ name: m[1].trim(), arguments: obj?.arguments ?? {} });
      spans.push(m[0]);
    }
    if (calls.length) families.push({ calls, spans });
  }

  // 9. OpenCode / Codex `to=name {...}`
  {
    const calls = [];
    const spans = [];
    for (const m of raw.matchAll(OPENCODE_TOOL_RE)) {
      const obj = parseCallObject(tolerantJsonParse(m[2].trim()));
      calls.push({ name: m[1].trim(), arguments: obj?.arguments ?? {} });
      spans.push(m[0]);
    }
    if (calls.length) families.push({ calls, spans });
  }

  // 10. Mistral / Llama [TOOL_CALLS][...]
  {
    const calls = [];
    const spans = [];
    for (const m of raw.matchAll(MISTRAL_TOOL_RE)) {
      const items = tolerantJsonParse(m[1]);
      if (!Array.isArray(items)) continue;
      let took = 0;
      for (const item of items) {
        const obj = parseCallObject(item);
        if (!obj) continue;
        calls.push(obj);
        took += 1;
      }
      if (took) spans.push(m[0]);
    }
    if (calls.length) families.push({ calls, spans });
  }

  // 10b. XML-tag form using the TOOL NAME as the element:
  //      <execute_code code="import os…"></execute_code>
  //      <terminal command="date -Is"></terminal>
  // The model writes arguments as attributes and sometimes the payload as the
  // body. Only declared tool names are considered. Collected across ALL tools
  // first so the calls keep their document order.
  if (catalogue.size) {
    const found = [];
    for (const declared of catalogue.keys()) {
      const esc = declared.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const tagRe = new RegExp(`<${esc}\\b([^<>]*)>([\\s\\S]*?)</${esc}>`, "gi");
      const selfRe = new RegExp(`<${esc}\\b([^<>]*?)/>`, "gi");
      const schema = catalogue.get(declared) || {};
      const props = Object.keys(schema.properties || {});
      const build = (attrText, body) => {
        const attrs = attrsOf(attrText);
        const args = {};
        let keys = 0;
        for (const [k, v] of Object.entries(attrs)) {
          if (k === "string" || k === "type") continue;
          args[k] = paramValue({ string: attrs.string }, v);
          keys += 1;
        }
        const trimmedBody = extractCdata(String(body ?? "").trim());
        if (trimmedBody) {
          const bodyKey = ["code", "content", "command", "prompt", "text", "input", "query", "path"].find(
            (k) => props.includes(k) && args[k] === undefined
          ) || (props.length === 1 ? props[0] : null);
          if (bodyKey) {
            args[bodyKey] = trimmedBody;
            keys += 1;
          }
        }
        return keys === 0 ? null : { name: declared, arguments: args };
      };
      for (const m of raw.matchAll(tagRe)) {
        const call = build(m[1], m[2]);
        if (call) found.push({ index: m.index, call, span: m[0] });
      }
      for (const m of raw.matchAll(selfRe)) {
        const call = build(m[1], "");
        if (call) found.push({ index: m.index, call, span: m[0] });
      }
    }
    found.sort((a, b) => a.index - b.index);
    if (found.length) {
      families.push({ calls: found.map((f) => f.call), spans: found.map((f) => f.span) });
    }
  }

  // 11. A bare JSON object naming a declared tool, anywhere in the prose.
  //     Brace-counted (not regex) so arbitrarily nested arguments parse, and
  //     guarded twice: the name must be one the client offered, and only the
  //     OUTERMOST balanced block is considered.
  if (catalogue.size) {
    const calls = [];
    const spans = [];
    for (const candidate of scanJsonObjects(raw)) {
      if (!/"(?:name|tool|tool_name)"\s*:/.test(candidate)) continue;
      const obj = parseCallObject(tolerantJsonParse(candidate));
      if (!obj) continue;
      if (!resolveDeclaredName(obj.name, catalogue)) continue;
      calls.push(obj);
      spans.push(candidate);
    }
    if (calls.length) families.push({ calls, spans });
  }

  return families;
}

/**
 * When a reply already carried tool markup, any leftover JSON block whose keys
 * are argument names the offered tools declare is residue from an unbound call
 * (a truncated envelope, or an arguments array the model printed on its own).
 * It is never part of the user-facing answer, so it goes too.
 */
function deepDeclaredKeys(schema) {
  const names = new Set();
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 8) return;
    if (Array.isArray(node)) {
      node.forEach((n) => visit(n, depth + 1));
      return;
    }
    if (node.properties && typeof node.properties === "object") {
      for (const [k, v] of Object.entries(node.properties)) {
        names.add(k);
        visit(v, depth + 1);
      }
    }
    for (const key of ["items", "anyOf", "oneOf", "allOf", "additionalProperties"]) visit(node[key], depth + 1);
  };
  visit(schema, 0);
  return names;
}

function stripArgResidue(content, catalogue) {
  if (!catalogue.size) return content;
  const argKeys = new Set();
  for (const schema of catalogue.values()) {
    for (const k of deepDeclaredKeys(schema)) argKeys.add(k);
  }
  if (argKeys.size === 0) return content;
  let out = content;
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (const candidate of scanJsonObjects(out)) {
      let parsed;
      try { parsed = JSON.parse(candidate); } catch { continue; }
      const entries = Array.isArray(parsed) ? parsed : [parsed];
      const keys = new Set();
      let allObjects = true;
      for (const entry of entries) {
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          for (const k of Object.keys(entry)) keys.add(k);
        } else {
          allObjects = false;
        }
      }
      if (keys.size === 0) continue;
      const hits = [...keys].filter((k) => argKeys.has(k)).length;
      const envelope = keys.has("name") || keys.has("arguments") || keys.has("calls");
      // An array of empty objects is the leftover of a stripped array; it is
      // residue only when the reply already carried tool markup.
      if (!envelope && hits < 2) {
        if (!(allObjects && Array.isArray(parsed) && parsed.length > 0 && entries.every((e) => Object.keys(e).length === 0))) continue;
      }
      const next = out.split(candidate).join("");
      if (next !== out) {
        out = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  // Drop emptied array shells left behind by the pass above.
  out = out.replace(/\[\s*\]/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return out;
}

/**
 * Skip a balanced `{...}` or `[...]` block starting at index i (string-aware).
 * Returns the index just past the block, or -1 when it never closes.
 */
function skipBalanced(text, i) {
  const s = String(text ?? "");
  const open = s[i];
  if (open !== "{" && open !== "[") return -1;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let j = i; j < s.length; j += 1) {
    const ch = s[j];
    if (escaped) { escaped = false; continue; }
    if (ch === "\\") { if (inString) escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return j + 1;
    }
  }
  return -1;
}

/**
 * The model sometimes echoes the flattened transcript back as its answer:
 *
 *   Tool Result (terminal):
 *   {"output": "...", "exit_code": 0}
 *
 *   Assistant: <the real answer>
 *
 * None of that is part of the reply. Drop every "Tool Result (…):" entry with
 * its JSON payload and strip the "Assistant:" / "User:" role labels.
 */
function stripTranscriptEcho(text) {
  const src = String(text ?? "");
  if (!/Tool Result \(|(?:^|\n)[ \t]*(?:Assistant|User):/i.test(src)) return src;
  let out = "";
  let last = 0;
  const labelRe = /(^|\n)[ \t]*Tool Result \([^)\n]*\):[ \t]*\n?/gi;
  let m;
  while ((m = labelRe.exec(src)) !== null) {
    out += src.slice(last, m.index + m[1].length);
    let i = m.index + m[0].length;
    // Skip the payload that follows the label: a JSON block if there is one,
    // otherwise the remainder of the line.
    let j = i;
    while (j < src.length && /[ \t\r\n]/.test(src[j])) j += 1;
    if (src[j] === "{" || src[j] === "[") {
      const end = skipBalanced(src, j);
      if (end > 0) i = end;
    } else {
      const nl = src.indexOf("\n", i);
      i = nl === -1 ? src.length : nl;
    }
    last = i;
    labelRe.lastIndex = i;
  }
  out += src.slice(last);
  return out.replace(/(^|\n)[ \t]*(?:Assistant|User):[ \t]*/g, "$1");
}

/**
 * Remove every trace of tool markup from the visible answer. */
export function scrubReplyContent(raw, spans, catalogue = null, hadMarkup = false) {
  let content = String(raw ?? "");
  for (const span of spans) {
    if (span) content = content.split(span).join("");
  }
  const blockRes = [
    DSML_BLOCK_RE,
    DSML_INVOKE_RE,
    DSML_PARAM_RE,
    /<invoke\b[^>]*>[\s\S]*?<\/invoke>/gi,
    /<antml:invoke\b[^>]*>[\s\S]*?<\/antml:invoke>/gi,
    /<tool_use\b[^>]*>[\s\S]*?<\/tool_use>/gi,
    /<parameter\b[^>]*>[\s\S]*?<\/parameter>/gi,
    /<tool_call\b[^>]*>[\s\S]*?<\/tool_call>/gi,
    /<tool>[\s\S]*?<\/tool>/gi,
    /<function\s*=\s*["']?[A-Za-z_][\w.-]*["']?\s*>[\s\S]*?<\/function>/gi,
    /<｜tool▁calls▁begin｜>[\s\S]*?<｜tool▁calls▁end｜>/g,
    /\[TOOL_CALLS\][\s\S]*?\]/g,
  ];
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (const re of blockRes) {
      const next = content.replace(re, "");
      if (next !== content) {
        content = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  // XML elements named after a declared tool (<execute_code …>…</execute_code>)
  // are tool markup whatever the parser made of them.
  if (catalogue) {
    for (const declared of catalogue.keys()) {
      const esc = declared.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      content = content.replace(new RegExp(`<${esc}\\b[^<>]*>[\\s\\S]*?<\\/${esc}>`, "gi"), "");
      content = content.replace(new RegExp(`<${esc}\\b[^<>]*?/>`, "gi"), "");
    }
  }
  // Unclosed markup: everything from a stray DSML/XML tag onward is residue.
  const dsmlAt = content.search(DSML_ANY_RE);
  if (dsmlAt >= 0) content = content.slice(0, dsmlAt);
  const xmlAt = content.search(/<(?:invoke|parameter|tool_use|antml:invoke)\b[^>]*>/i);
  if (xmlAt >= 0) content = content.slice(0, xmlAt);
  content = content
    .replace(DSML_LEFTOVER_RE, "")
    .replace(/<\/?(?:invoke|parameter|tool_use|antml:invoke)\b[^>]*>/gi, "")
    .replace(TOOL_CALL_MARKER, "")
    .replace(/FINISHED/g, "")
    .replace(/\[citation:\d+\]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (hadMarkup && catalogue) content = stripArgResidue(content, catalogue);
  content = stripTranscriptEcho(content);
  return content.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Reasoning (thinking) text goes through the same scrubber: the model
 * sometimes writes its tool call inside a THINK fragment, or echoes the
 * transcript back there. Nothing that looks like tool markup may reach
 * reasoning_content either.
 */
export function scrubThinkingText(raw, requestedTools = null) {
  const catalogue = catalogueOf(requestedTools);
  return scrubReplyContent(raw, [], catalogue, false);
}

/**
 * A `tool_call`/`tool_calls` bundle is the deferred-tool bridge: the model wraps
 * several calls as `{calls:[{name, arguments}, ...]}`. Local clients accept one
 * entry per bundle (Hermes rejects a multi-entry batch for local tools), so
 * unwrap it here into ordinary top-level calls. A bundle that names an
 * undeclared tool keeps its wrapper and is handled by the normal drop path.
 */
function expandCallBundles(calls, catalogue) {
  const out = [];
  for (const call of calls) {
    const isBundle = call.name === "tool_call" || call.name === "tool_calls";
    const entries = isBundle && Array.isArray(call.arguments?.calls) ? call.arguments.calls : null;
    if (!entries || entries.length === 0) {
      out.push(call);
      continue;
    }
    const expanded = [];
    for (const entry of entries) {
      const obj = parseCallObject(entry);
      if (!obj) continue;
      if (catalogue.size && !resolveDeclaredName(obj.name, catalogue)) {
        expanded.length = 0;
        break;
      }
      expanded.push(obj);
    }
    if (expanded.length === 0) {
      out.push(call);
      continue;
    }
    for (const obj of expanded) out.push(obj);
  }
  return out;
}

/**
 * Does a reply announce a tool without performing one?
 *
 * "Let me call delegate_task now." and then nothing: the turn dies with no
 * action. Conservative on purpose - an answer that already carries a result
 * must not trigger a retry.
 */
export function looksLikeUnexecutedIntent(text) {
  const body = String(text ?? "").trim();
  if (!body) return false;
  if (DSML_ANY_RE.test(body) || /<tool>|<tool_call|\[TOOL_CALLS\]/.test(body)) return false;
  const intent =
    /(?:^|\n)\s*(?:I(?:'ll| will| am going to| need to)|Let me|Now (?:I|let me)|Next,? I(?:'ll| will)|Saya akan|Mari saya)\b/i.test(body) ||
    /\b(?:let me|I'll|I will|I'm going to|I am going to)\s+(?:call|use|invoke|run|check|read|look|inspect|list|search|find|open|verify|test|grep|load|fetch)\b/i.test(body);
  if (!intent) return false;
  const looksAnswered = /\b(?:is|are|was|were|contains?|shows?|found|equals?|total)\b[\s\S]{0,80}\d/.test(body) && body.length > 120;
  return !looksAnswered;
}

/**
 * Recover tool calls from a model reply.
 *
 * @param {string} text    the model's visible answer
 * @param {Array}  [tools] the catalogue the client offered; enables name repair
 *                         and argument filtering/coercion. Omit to accept any name.
 * @returns {{content:string, calls:Array<{id?:string,name:string,arguments:object}>, dropped:string[]}}
 */
export function parseToolCallReply(text, requestedTools = null) {
  const raw = String(text ?? "");
  const catalogue = catalogueOf(requestedTools);
  const typesByTool = argTypesByTool(requestedTools);

  const calls = [];
  const dropped = [];
  const seen = new Set();
  const spans = [];

  for (const family of collectFamilies(raw, catalogue)) {
    // A later family often re-finds the same JSON nested inside a span an
    // earlier family already claimed (e.g. the bare-object scanner reading the
    // `calls` array of a DSML invoke). Skip anything fully contained.
    if (spans.length > 0 && family.spans.length > 0 &&
        family.spans.every((span) => spans.some((outer) => outer.includes(span)))) {
      continue;
    }
    let took = 0;
    for (const call of family.calls) {
      const resolved = resolveDeclaredName(call.name, catalogue);
      if (!resolved) {
        if (!dropped.includes(call.name)) dropped.push(call.name);
        continue;
      }
      let args = call.arguments && typeof call.arguments === "object" ? call.arguments : {};
      const schema = catalogue.get(resolved);
      const declared = schema ? declaredArgNames(schema) : new Set();
      if (declared.size) {
        const filtered = {};
        for (const [k, v] of Object.entries(args)) if (declared.has(k)) filtered[k] = v;
        if (Object.keys(filtered).length) args = filtered;
      }
      args = coerceArgsForSchema(resolved, args, typesByTool);
      const key = `${resolved}:${JSON.stringify(args)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      calls.push({ name: resolved, arguments: args });
      took += 1;
    }
    // The family's spans are claimed whenever the reply carried that dialect -
    // not only when a call bound. A malformed sibling block of an otherwise
    // valid batch must be scrubbed too, or its parameters leak as chat text.
    if (took > 0 || family.spans.length > 0) {
      for (const span of family.spans) if (span && !spans.includes(span)) spans.push(span);
    }
  }

  // Expand `tool_call{calls:[...]}` bundles and drop anything duplicated by
  // the expansion (a bundle entry that also matched another family).
  const expanded = [];
  const finalSeen = new Set();
  for (const call of expandCallBundles(calls, catalogue)) {
    const key = `${call.name}:${JSON.stringify(call.arguments)}`;
    if (finalSeen.has(key)) continue;
    finalSeen.add(key);
    expanded.push(call);
  }

  const hadMarkup = spans.length > 0 || DSML_ANY_RE.test(raw);
  let content = scrubReplyContent(raw, spans, catalogue, hadMarkup);
  const answerTag = content.match(ANSWER_TAG_RE);
  if (answerTag) content = answerTag[1].trim();

  return { content, calls: expanded, dropped };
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
