// Native-forward tool translation for the Capy provider.
//
// Capy jam agents emit native tool_use blocks ({ toolCallId, toolName, args })
// against their own tool vocabulary. xrouter forwards those calls to the client
// harness (Claude Code, Hermes, OpenAI-style clients) by mapping each Capy tool
// to the matching tool in the request's tools[] list and reshaping args to that
// tool's schema.

import path from "node:path";
import { randomBytes } from "node:crypto";

const HARNESS_SIGNATURES = [
  ["claude-code", ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "TodoWrite"]],
  ["hermes", ["terminal", "read_file", "write_file", "patch", "search_files", "web_search"]],
  ["openai", ["bash", "read", "write", "edit", "apply_patch"]],
];

const SEARCH_CANDIDATES = ["Glob", "Grep", "search_files", "glob", "grep"];

const TOOL_MAP = {
  bash: {
    candidates: ["Bash", "bash", "terminal", "shell", "run_command", "execute_command"],
    buildArgs(args, target) {
      if (target === "run_command" || target === "execute_command") {
        return { command: args.command };
      }
      if (target === "Bash") {
        const timeoutMs = args.timeoutSeconds ? Math.min(Math.round(args.timeoutSeconds * 1000), 600000) : null;
        return { command: args.command, ...(timeoutMs ? { timeout: timeoutMs } : {}) };
      }
      return {
        command: args.command,
        ...(args.timeoutSeconds ? { timeout: args.timeoutSeconds } : {}),
      };
    },
  },
  read: {
    candidates: ["Read", "read", "read_file", "view_file"],
    buildArgs(args, target) {
      const sourcePath = args.path ?? args.file_path;
      const range = {
        ...(args.offset ? { offset: args.offset } : {}),
        ...(args.limit ? { limit: args.limit } : {}),
      };
      return target === "Read" ? { file_path: sourcePath, ...range } : { path: sourcePath, ...range };
    },
  },
  write: {
    candidates: ["Write", "write", "write_file", "create_file"],
    buildArgs(args, target) {
      const sourcePath = args.path ?? args.file_path;
      return target === "Write"
        ? { file_path: sourcePath, content: args.content }
        : { path: sourcePath, content: args.content };
    },
  },
  edit: {
    candidates: ["Edit", "edit", "edit_file", "patch", "str_replace_editor"],
    buildArgs(args, target) {
      const sourcePath = args.path ?? args.file_path;
      const replaceAll = args.replaceAll ?? args.replace_all;
      const edit = {
        old_string: args.oldString ?? args.old_string,
        new_string: args.newString ?? args.new_string,
        ...(replaceAll ? { replace_all: true } : {}),
      };
      return target === "Edit" ? { file_path: sourcePath, ...edit } : { path: sourcePath, ...edit };
    },
  },
  apply_patch: {
    candidates: ["apply_patch", "patch"],
    buildArgs(args, target) {
      const patchText = args.patchText ?? args.patch;
      return target === "apply_patch" ? { patchText } : { patch: patchText };
    },
  },
  web_search: {
    candidates: ["WebSearch", "web_search", "search_web"],
    buildArgs: (args) => ({ query: args.query }),
  },
  web_fetch: {
    candidates: ["WebFetch", "web_fetch", "fetch"],
    buildArgs: (args) => ({ url: args.url }),
  },
  glob: {
    candidates: ["Glob", "glob", "search_files", "Grep", "grep"],
    buildArgs: (args) => ({ ...args }),
  },
  grep: {
    candidates: ["Grep", "grep", "search_files", "Glob", "glob"],
    buildArgs: (args) => ({ ...args }),
  },
  search: {
    candidates: ["search_files", "Grep", "grep", "Glob", "glob"],
    buildArgs: (args) => ({ ...args }),
  },
  context_scan: {
    candidates: SEARCH_CANDIDATES,
    buildArgs: (args) => ({ ...args }),
  },
  workspace_index: {
    candidates: SEARCH_CANDIDATES,
    buildArgs: (args) => ({ ...args }),
  },
};

// ---------------------------------------------------------------- execute code
//
// Capy's `execute` tool runs a JS sandbox whose `tools.capy.<name>({...})`
// calls are the agent's real tool calls (tools.capy.bash({command}),
// tools.capy.read({path}), ...). The sandbox itself runs server-side; xrouter
// parses those calls out of the code so the harness executes them instead of
// the Capy device.

function skipJsWs(src, i) {
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}

function readJsString(src, i, quote, env) {
  let out = "";
  let j = i + 1;
  while (j < src.length) {
    const ch = src[j];
    if (ch === "\\") {
      const next = src[j + 1];
      if (next === undefined) return null;
      if (next === "u" && /^[0-9a-fA-F]{4}$/.test(src.slice(j + 2, j + 6))) {
        out += String.fromCharCode(parseInt(src.slice(j + 2, j + 6), 16));
        j += 6;
        continue;
      }
      const escapes = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"', "`": "`", $: "$" };
      out += Object.prototype.hasOwnProperty.call(escapes, next) ? escapes[next] : next;
      j += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && src[j + 1] === "{") {
      let depth = 1;
      let k = j + 2;
      while (k < src.length && depth > 0) {
        if (src[k] === "{") depth += 1;
        else if (src[k] === "}") depth -= 1;
        k += 1;
      }
      const expr = src.slice(j + 2, k - 1).trim();
      const ident = /^[A-Za-z_$][\w$]*$/.test(expr) ? expr : null;
      if (ident && Object.prototype.hasOwnProperty.call(env, ident)) {
        const value = env[ident];
        out += value === undefined || value === null ? "" : String(value);
      } else {
        out += src.slice(j, k);
      }
      j = k;
      continue;
    }
    if (ch === quote) return { value: out, end: j + 1 };
    out += ch;
    j += 1;
  }
  return null;
}

function parseJsLiteral(src, i, env) {
  i = skipJsWs(src, i);
  const ch = src[i];
  if (ch === undefined) return null;
  if (ch === "{") return parseJsObject(src, i, env);
  if (ch === "[") return parseJsArray(src, i, env);
  if (ch === '"' || ch === "'" || ch === "`") {
    const s = readJsString(src, i, ch, env);
    return s ? { value: s.value, end: s.end } : null;
  }
  if (ch === "-" || ch === "+" || (ch >= "0" && ch <= "9")) {
    const m = /^[+-]?(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(src.slice(i));
    if (!m) return null;
    return { value: Number(m[0]), end: i + m[0].length };
  }
  const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
  if (m) {
    const word = m[0];
    if (word === "true") return { value: true, end: i + word.length };
    if (word === "false") return { value: false, end: i + word.length };
    if (word === "null") return { value: null, end: i + word.length };
    if (word === "undefined") return { value: undefined, end: i + word.length };
    if (Object.prototype.hasOwnProperty.call(env, word)) return { value: env[word], end: i + word.length };
    return { value: undefined, end: i + word.length, unresolved: true };
  }
  return null;
}

function parseJsValue(src, i, env) {
  const first = parseJsLiteral(src, i, env);
  if (!first) return null;
  let value = first.value;
  let end = first.end;
  let unresolved = first.unresolved === true;
  while (true) {
    const j = skipJsWs(src, end);
    if (src[j] !== "+") break;
    const next = parseJsLiteral(src, j + 1, env);
    if (!next) break;
    if (next.unresolved) unresolved = true;
    if (!unresolved) {
      if (typeof value === "string" || typeof next.value === "string") value = `${value ?? ""}${next.value ?? ""}`;
      else value = Number(value) + Number(next.value);
    }
    end = next.end;
  }
  return { value, end, ...(unresolved ? { unresolved: true } : {}) };
}

function parseJsArray(src, i, env) {
  const arr = [];
  let unresolved = false;
  let j = i + 1;
  while (true) {
    j = skipJsWs(src, j);
    if (src[j] === "]") return { value: arr, end: j + 1, ...(unresolved ? { unresolved: true } : {}) };
    if (src[j] === undefined) return null;
    const v = parseJsValue(src, j, env);
    if (!v) return null;
    if (v.unresolved) unresolved = true;
    else arr.push(v.value);
    j = skipJsWs(src, v.end);
    if (src[j] === ",") {
      j += 1;
      continue;
    }
    if (src[j] === "]") return { value: arr, end: j + 1, ...(unresolved ? { unresolved: true } : {}) };
    return null;
  }
}

function parseJsObject(src, i, env) {
  const obj = {};
  let unresolved = false;
  let j = i + 1;
  while (true) {
    j = skipJsWs(src, j);
    if (src[j] === "}") return { value: obj, end: j + 1, ...(unresolved ? { unresolved: true } : {}) };
    if (src[j] === undefined) return null;
    let key;
    if (src[j] === '"' || src[j] === "'" || src[j] === "`") {
      const s = readJsString(src, j, src[j], env);
      if (!s) return null;
      key = s.value;
      j = s.end;
    } else {
      const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(j));
      if (!m) return null;
      key = m[0];
      j += key.length;
    }
    j = skipJsWs(src, j);
    if (src[j] === ":") {
      const v = parseJsValue(src, j + 1, env);
      if (!v) return null;
      if (v.unresolved) unresolved = true;
      else obj[key] = v.value;
      j = v.end;
    } else if (src[j] === "," || src[j] === "}") {
      if (Object.prototype.hasOwnProperty.call(env, key)) obj[key] = env[key];
      else unresolved = true;
    } else {
      return null;
    }
    j = skipJsWs(src, j);
    if (src[j] === ",") {
      j += 1;
      continue;
    }
    if (src[j] === "}") return { value: obj, end: j + 1, ...(unresolved ? { unresolved: true } : {}) };
    return null;
  }
}

function collectExecuteEnv(code) {
  const env = {};
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g;
  let match;
  while ((match = re.exec(code))) {
    const parsed = parseJsValue(code, match.index + match[0].length, env);
    if (parsed && !parsed.unresolved) env[match[1]] = parsed.value;
  }
  return env;
}

export function extractCapyExecuteCalls(code) {
  if (typeof code !== "string" || code.length === 0) return [];
  const env = collectExecuteEnv(code);
  const calls = [];
  const re = /\btools\s*\.\s*capy\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  let match;
  while ((match = re.exec(code))) {
    const toolName = match[1];
    const argStart = skipJsWs(code, match.index + match[0].length);
    let args = {};
    if (code[argStart] === "{") {
      const parsed = parseJsObject(code, argStart, env);
      if (parsed) args = parsed.value;
    } else if (code[argStart] !== ")") {
      const idm = /^[A-Za-z_$][\w$]*/.exec(code.slice(argStart));
      if (idm && Object.prototype.hasOwnProperty.call(env, idm[0])) {
        const value = env[idm[0]];
        if (value && typeof value === "object" && !Array.isArray(value)) args = value;
      }
    }
    calls.push({ toolName, args });
  }
  return calls;
}

function hasRequiredExecuteArgs(toolName, args) {
  switch (toolName) {
    case "bash":
      return typeof args.command === "string" && args.command.length > 0;
    case "read":
      return typeof (args.path ?? args.file_path) === "string" && (args.path ?? args.file_path).length > 0;
    case "write":
      return typeof (args.path ?? args.file_path) === "string" && typeof args.content === "string";
    case "edit":
      return (
        typeof (args.path ?? args.file_path) === "string" &&
        typeof (args.oldString ?? args.old_string) === "string" &&
        typeof (args.newString ?? args.new_string) === "string"
      );
    case "apply_patch":
      return typeof (args.patchText ?? args.patch) === "string";
    case "web_search":
      return typeof args.query === "string" && args.query.length > 0;
    case "web_fetch":
      return typeof args.url === "string" && args.url.length > 0;
    default:
      return true;
  }
}

function toolNameOf(tool) {
  if (typeof tool === "string") return tool;
  if (!tool || typeof tool !== "object") return "";
  if (typeof tool.function?.name === "string") return tool.function.name;
  if (typeof tool.name === "string") return tool.name;
  if (typeof tool.toolName === "string") return tool.toolName;
  return "";
}

function toolNames(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map(toolNameOf).filter(Boolean);
}

function normalizeWorkspacePath(value, workspaceRoot) {
  if (typeof value !== "string" || !value) return value;
  if (typeof workspaceRoot !== "string" || !workspaceRoot) return value;
  if (!path.isAbsolute(value)) return value;
  const relative = path.relative(path.resolve(workspaceRoot), value);
  if (relative === "") return ".";
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return value;
  }
  return relative;
}

function normalizeArgsPaths(args, workspaceRoot) {
  if (typeof workspaceRoot !== "string" || !workspaceRoot) return args;
  const normalized = { ...args };
  if (typeof normalized.path === "string") {
    normalized.path = normalizeWorkspacePath(normalized.path, workspaceRoot);
  }
  if (typeof normalized.file_path === "string") {
    normalized.file_path = normalizeWorkspacePath(normalized.file_path, workspaceRoot);
  }
  return normalized;
}

function extractContentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && typeof part === "object" && (part.type === "text" || typeof part.text === "string"))
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("\n");
  }
  return "";
}

export function detectHarness(tools = []) {
  const available = new Set(toolNames(tools));
  for (const [harness, signatures] of HARNESS_SIGNATURES) {
    if (signatures.some((name) => available.has(name))) return harness;
  }
  return "generic";
}

export function generateToolCallId() {
  return `call_${randomBytes(12).toString("hex")}`;
}

export function translateCapyToolUse({ toolUse, tools = [], harness = null, workspaceRoot = null } = {}) {
  const use = toolUse && typeof toolUse === "object" ? toolUse : {};
  const toolName = typeof use.toolName === "string" ? use.toolName : "";
  const args = use.args && typeof use.args === "object" && !Array.isArray(use.args) ? use.args : {};

  if (toolName === "message_user") return { final: true };

  const names = toolNames(tools);
  const available = new Set(names);

  if (toolName === "execute") {
    const toolCalls = [];
    for (const call of extractCapyExecuteCalls(args.code)) {
      const callSpec = Object.prototype.hasOwnProperty.call(TOOL_MAP, call.toolName) ? TOOL_MAP[call.toolName] : null;
      if (!callSpec) continue;
      const callTarget = callSpec.candidates.find((candidate) => available.has(candidate)) || null;
      if (!callTarget) continue;
      const callArgs = { ...call.args };
      if (call.toolName === "bash" && callArgs.timeout !== undefined && callArgs.timeoutSeconds === undefined) {
        callArgs.timeoutSeconds = callArgs.timeout;
      }
      if (!hasRequiredExecuteArgs(call.toolName, callArgs)) continue;
      const translated = normalizeArgsPaths(callSpec.buildArgs(callArgs, callTarget), workspaceRoot);
      toolCalls.push({
        id: toolCalls.length === 0 && use.toolCallId ? use.toolCallId : generateToolCallId(),
        type: "function",
        function: {
          name: callTarget,
          arguments: JSON.stringify(translated),
        },
      });
    }
    if (toolCalls.length > 0) return { toolCalls, harness: harness || detectHarness(tools) };
    return {
      errorResult: {
        toolCallId: use.toolCallId || null,
        toolName: use.toolName,
        content: `Tool execute did not call any tool available in this harness. Available tools: ${names.join(", ")}`,
      },
    };
  }

  const spec = Object.prototype.hasOwnProperty.call(TOOL_MAP, toolName) ? TOOL_MAP[toolName] : null;
  const target = spec ? spec.candidates.find((candidate) => available.has(candidate)) || null : null;

  if (!target) {
    return {
      errorResult: {
        toolCallId: use.toolCallId || null,
        toolName: use.toolName,
        content: `Tool ${toolName} is not available in this harness. Available tools: ${names.join(", ")}`,
      },
    };
  }

  const translated = normalizeArgsPaths(spec.buildArgs(args, target), workspaceRoot);

  return {
    toolCall: {
      id: use.toolCallId || generateToolCallId(),
      type: "function",
      function: {
        name: target,
        arguments: JSON.stringify(translated),
      },
    },
    harness: harness || detectHarness(tools),
  };
}

export function toolResultLines(messages = []) {
  if (!Array.isArray(messages)) return [];
  const nameByCallId = new Map();
  const lines = [];

  for (const message of messages) {
    if (!message || typeof message !== "object") continue;

    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const id = call?.id;
        const name = call?.function?.name ?? call?.name;
        if (id && typeof name === "string" && name) nameByCallId.set(id, name);
      }
      continue;
    }

    if (message.role !== "tool") continue;

    const toolCallId = message.tool_call_id ?? message.toolCallId ?? null;
    const directName = typeof message.name === "string" && message.name ? message.name : null;
    const name = directName || (toolCallId ? nameByCallId.get(toolCallId) : null) || "tool";

    lines.push({
      toolCallId,
      name,
      content: extractContentText(message.content),
    });
  }

  return lines;
}

export function formatToolResultForPrompt(messages = []) {
  return toolResultLines(messages)
    .map(({ name, content }) => `Tool result (${name}): ${content}`)
    .join("\n");
}
