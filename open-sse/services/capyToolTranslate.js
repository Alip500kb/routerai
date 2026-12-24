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
