import { describe, expect, it } from "vitest";
import {
  detectHarness,
  extractCapyExecuteCalls,
  formatToolResultForPrompt,
  generateToolCallId,
  toolResultLines,
  translateCapyToolUse,
} from "../../open-sse/services/capyToolTranslate.js";

const tool = (name) => ({
  type: "function",
  function: {
    name,
    description: `${name} tool`,
    parameters: { type: "object", properties: {} },
  },
});

const CLAUDE_CODE_TOOLS = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebFetch"].map(tool);
const HERMES_TOOLS = ["terminal", "read_file", "write_file", "patch", "search_files", "web_search"].map(tool);
const OPENAI_TOOLS = ["bash", "read", "write", "edit", "apply_patch"].map(tool);

const parseArgs = (result) => JSON.parse(result.toolCall.function.arguments);

describe("detectHarness", () => {
  it("detects claude-code from Claude Code tools", () => {
    expect(detectHarness(CLAUDE_CODE_TOOLS)).toBe("claude-code");
  });

  it("detects hermes from Hermes tools", () => {
    expect(detectHarness(HERMES_TOOLS)).toBe("hermes");
  });

  it("detects openai from OpenAI tools", () => {
    expect(detectHarness(OPENAI_TOOLS)).toBe("openai");
  });

  it("returns generic for empty or unrelated tools", () => {
    expect(detectHarness([])).toBe("generic");
    expect(detectHarness([tool("get_weather"), tool("send_email")])).toBe("generic");
    expect(detectHarness()).toBe("generic");
  });

  it("matches signature names case-sensitively", () => {
    expect(detectHarness([tool("Bash")])).toBe("claude-code");
    expect(detectHarness([tool("bash")])).toBe("openai");
    expect(detectHarness([tool("BASH")])).toBe("generic");
    expect(detectHarness([tool("Read")])).toBe("claude-code");
    expect(detectHarness([tool("read")])).toBe("openai");
  });

  it("detects claude-code from TodoWrite and hermes from web_search", () => {
    expect(detectHarness([tool("TodoWrite")])).toBe("claude-code");
    expect(detectHarness([tool("web_search")])).toBe("hermes");
  });

  it("prefers claude-code when several signatures are present", () => {
    expect(detectHarness([tool("terminal"), tool("Bash"), tool("bash")])).toBe("claude-code");
    expect(detectHarness([tool("bash"), tool("terminal")])).toBe("hermes");
  });

  it("tolerates non-array input", () => {
    expect(detectHarness(null)).toBe("generic");
    expect(detectHarness("Bash")).toBe("generic");
  });
});

describe("generateToolCallId", () => {
  it("returns call_ plus 24 hex characters", () => {
    const id = generateToolCallId();
    expect(id).toMatch(/^call_[0-9a-f]{24}$/);
  });

  it("generates unique ids", () => {
    const ids = new Set(Array.from({ length: 50 }, () => generateToolCallId()));
    expect(ids.size).toBe(50);
  });
});

describe("translateCapyToolUse — message_user", () => {
  it("returns { final: true } for a final message_user", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_1", toolName: "message_user", args: { state: "final", text: "done" } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result).toEqual({ final: true });
  });

  it("returns { final: true } for any message_user even without tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_2", toolName: "message_user", args: { state: "progress", text: "working" } },
    });
    expect(result).toEqual({ final: true });
  });
});

describe("translateCapyToolUse — bash", () => {
  it("maps to Bash for Claude Code with timeout in milliseconds", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_bash", toolName: "bash", args: { command: "ls -la", timeoutSeconds: 30 } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result.harness).toBe("claude-code");
    expect(result.toolCall).toEqual({
      id: "call_bash",
      type: "function",
      function: { name: "Bash", arguments: JSON.stringify({ command: "ls -la", timeout: 30000 }) },
    });
  });

  it("caps the Claude Code Bash timeout at 600000 ms", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_bash", toolName: "bash", args: { command: "sleep 1", timeoutSeconds: 900 } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(parseArgs(result)).toEqual({ command: "sleep 1", timeout: 600000 });
  });

  it("omits timeout when timeoutSeconds is absent", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_bash", toolName: "bash", args: { command: "pwd" } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(parseArgs(result)).toEqual({ command: "pwd" });
  });

  it("maps to bash for OpenAI tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_bash", toolName: "bash", args: { command: "npm test", timeoutSeconds: 120 } },
      tools: OPENAI_TOOLS,
    });
    expect(result.harness).toBe("openai");
    expect(result.toolCall.function.name).toBe("bash");
    expect(parseArgs(result)).toEqual({ command: "npm test", timeout: 120 });
  });

  it("maps to terminal for Hermes tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_bash", toolName: "bash", args: { command: "git status", timeoutSeconds: 10 } },
      tools: HERMES_TOOLS,
    });
    expect(result.harness).toBe("hermes");
    expect(result.toolCall.function.name).toBe("terminal");
    expect(parseArgs(result)).toEqual({ command: "git status", timeout: 10 });
  });

  it("maps to shell with timeout", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_bash", toolName: "bash", args: { command: "echo hi", timeoutSeconds: 5 } },
      tools: [tool("shell")],
    });
    expect(result.toolCall.function.name).toBe("shell");
    expect(parseArgs(result)).toEqual({ command: "echo hi", timeout: 5 });
  });

  it("keeps only command for run_command and execute_command", () => {
    for (const name of ["run_command", "execute_command"]) {
      const result = translateCapyToolUse({
        toolUse: { toolCallId: "call_bash", toolName: "bash", args: { command: "make", timeoutSeconds: 60 } },
        tools: [tool(name)],
      });
      expect(result.toolCall.function.name).toBe(name);
      expect(parseArgs(result)).toEqual({ command: "make" });
    }
  });

  it("generates an id when toolCallId is missing", () => {
    const result = translateCapyToolUse({
      toolUse: { toolName: "bash", args: { command: "pwd" } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result.toolCall.id).toMatch(/^call_[0-9a-f]{24}$/);
  });
});

describe("translateCapyToolUse — read", () => {
  it("maps to Read with file_path, offset and limit", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_read", toolName: "read", args: { path: "src/app.js", offset: 10, limit: 20 } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result.toolCall.function.name).toBe("Read");
    expect(parseArgs(result)).toEqual({ file_path: "src/app.js", offset: 10, limit: 20 });
  });

  it("omits offset and limit when absent", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_read", toolName: "read", args: { path: "src/app.js" } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(parseArgs(result)).toEqual({ file_path: "src/app.js" });
  });

  it("maps to read for OpenAI tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_read", toolName: "read", args: { path: "src/app.js", offset: 5, limit: 10 } },
      tools: OPENAI_TOOLS,
    });
    expect(result.toolCall.function.name).toBe("read");
    expect(parseArgs(result)).toEqual({ path: "src/app.js", offset: 5, limit: 10 });
  });

  it("maps to read_file for Hermes tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_read", toolName: "read", args: { path: "README.md", limit: 50 } },
      tools: HERMES_TOOLS,
    });
    expect(result.toolCall.function.name).toBe("read_file");
    expect(parseArgs(result)).toEqual({ path: "README.md", limit: 50 });
  });

  it("maps to view_file when that is the available tool", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_read", toolName: "read", args: { path: "a.txt" } },
      tools: [tool("view_file")],
    });
    expect(result.toolCall.function.name).toBe("view_file");
    expect(parseArgs(result)).toEqual({ path: "a.txt" });
  });
});

describe("translateCapyToolUse — write", () => {
  it("maps to Write with file_path and content", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_write", toolName: "write", args: { path: "src/new.js", content: "export {};" } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result.toolCall.function.name).toBe("Write");
    expect(parseArgs(result)).toEqual({ file_path: "src/new.js", content: "export {};" });
  });

  it("maps to write for OpenAI tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_write", toolName: "write", args: { path: "src/new.js", content: "x" } },
      tools: OPENAI_TOOLS,
    });
    expect(result.toolCall.function.name).toBe("write");
    expect(parseArgs(result)).toEqual({ path: "src/new.js", content: "x" });
  });

  it("maps to write_file for Hermes tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_write", toolName: "write", args: { path: "src/new.js", content: "x" } },
      tools: HERMES_TOOLS,
    });
    expect(result.toolCall.function.name).toBe("write_file");
    expect(parseArgs(result)).toEqual({ path: "src/new.js", content: "x" });
  });

  it("maps to create_file when that is the available tool", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_write", toolName: "write", args: { path: "src/new.js", content: "x" } },
      tools: [tool("create_file")],
    });
    expect(result.toolCall.function.name).toBe("create_file");
    expect(parseArgs(result)).toEqual({ path: "src/new.js", content: "x" });
  });
});

describe("translateCapyToolUse — edit", () => {
  const args = { path: "src/app.js", oldString: "old", newString: "new" };

  it("maps to Edit with file_path, old_string and new_string", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_edit", toolName: "edit", args },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result.toolCall.function.name).toBe("Edit");
    expect(parseArgs(result)).toEqual({ file_path: "src/app.js", old_string: "old", new_string: "new" });
  });

  it("adds replace_all when replaceAll is true", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_edit", toolName: "edit", args: { ...args, replaceAll: true } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(parseArgs(result)).toEqual({
      file_path: "src/app.js",
      old_string: "old",
      new_string: "new",
      replace_all: true,
    });
  });

  it("omits replace_all when replaceAll is false", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_edit", toolName: "edit", args: { ...args, replaceAll: false } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(parseArgs(result)).toEqual({ file_path: "src/app.js", old_string: "old", new_string: "new" });
  });

  it("maps to edit for OpenAI tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_edit", toolName: "edit", args: { ...args, replaceAll: true } },
      tools: OPENAI_TOOLS,
    });
    expect(result.toolCall.function.name).toBe("edit");
    expect(parseArgs(result)).toEqual({
      path: "src/app.js",
      old_string: "old",
      new_string: "new",
      replace_all: true,
    });
  });

  it("maps to patch for Hermes tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_edit", toolName: "edit", args },
      tools: HERMES_TOOLS,
    });
    expect(result.toolCall.function.name).toBe("patch");
    expect(parseArgs(result)).toEqual({ path: "src/app.js", old_string: "old", new_string: "new" });
  });

  it("maps to edit_file and str_replace_editor when available", () => {
    for (const name of ["edit_file", "str_replace_editor"]) {
      const result = translateCapyToolUse({
        toolUse: { toolCallId: "call_edit", toolName: "edit", args },
        tools: [tool(name)],
      });
      expect(result.toolCall.function.name).toBe(name);
      expect(parseArgs(result)).toEqual({ path: "src/app.js", old_string: "old", new_string: "new" });
    }
  });
});

describe("translateCapyToolUse — apply_patch", () => {
  const patchText = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch";

  it("maps to apply_patch with patchText for OpenAI tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_patch", toolName: "apply_patch", args: { patchText } },
      tools: OPENAI_TOOLS,
    });
    expect(result.harness).toBe("openai");
    expect(result.toolCall.function.name).toBe("apply_patch");
    expect(parseArgs(result)).toEqual({ patchText });
  });

  it("maps to patch with patch for Hermes tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_patch", toolName: "apply_patch", args: { patchText } },
      tools: HERMES_TOOLS,
    });
    expect(result.harness).toBe("hermes");
    expect(result.toolCall.function.name).toBe("patch");
    expect(parseArgs(result)).toEqual({ patch: patchText });
  });

  it("returns an errorResult when the harness has no patch tool", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_patch", toolName: "apply_patch", args: { patchText } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result.errorResult).toEqual({
      toolCallId: "call_patch",
      toolName: "apply_patch",
      content:
        "Tool apply_patch is not available in this harness. Available tools: Bash, Read, Write, Edit, Glob, Grep, WebFetch",
    });
  });
});

describe("translateCapyToolUse — web_search and web_fetch", () => {
  it("maps web_search to web_search for Hermes tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_search", toolName: "web_search", args: { query: "vitest docs" } },
      tools: HERMES_TOOLS,
    });
    expect(result.harness).toBe("hermes");
    expect(result.toolCall.function.name).toBe("web_search");
    expect(parseArgs(result)).toEqual({ query: "vitest docs" });
  });

  it("maps web_search to WebSearch when available", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_search", toolName: "web_search", args: { query: "capy ai" } },
      tools: [...CLAUDE_CODE_TOOLS, tool("WebSearch")],
    });
    expect(result.toolCall.function.name).toBe("WebSearch");
    expect(parseArgs(result)).toEqual({ query: "capy ai" });
  });

  it("maps web_search to search_web when available", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_search", toolName: "web_search", args: { query: "xrouter" } },
      tools: [tool("search_web")],
    });
    expect(result.toolCall.function.name).toBe("search_web");
    expect(parseArgs(result)).toEqual({ query: "xrouter" });
  });

  it("maps web_fetch to WebFetch for Claude Code tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_fetch", toolName: "web_fetch", args: { url: "https://example.com" } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result.harness).toBe("claude-code");
    expect(result.toolCall.function.name).toBe("WebFetch");
    expect(parseArgs(result)).toEqual({ url: "https://example.com" });
  });

  it("maps web_fetch to web_fetch or fetch when available", () => {
    for (const name of ["web_fetch", "fetch"]) {
      const result = translateCapyToolUse({
        toolUse: { toolCallId: "call_fetch", toolName: "web_fetch", args: { url: "https://example.com" } },
        tools: [tool(name)],
      });
      expect(result.toolCall.function.name).toBe(name);
      expect(parseArgs(result)).toEqual({ url: "https://example.com" });
    }
  });
});

describe("translateCapyToolUse — glob, grep and search", () => {
  it("maps glob and grep to Glob and Grep for Claude Code", () => {
    const globResult = translateCapyToolUse({
      toolUse: { toolCallId: "call_glob", toolName: "glob", args: { pattern: "**/*.js", path: "src" } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(globResult.toolCall.function.name).toBe("Glob");
    expect(parseArgs(globResult)).toEqual({ pattern: "**/*.js", path: "src" });

    const grepResult = translateCapyToolUse({
      toolUse: { toolCallId: "call_grep", toolName: "grep", args: { pattern: "translateCapy", path: "open-sse" } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(grepResult.toolCall.function.name).toBe("Grep");
    expect(parseArgs(grepResult)).toEqual({ pattern: "translateCapy", path: "open-sse" });
  });

  it("maps glob and grep to search_files for Hermes", () => {
    for (const toolName of ["glob", "grep"]) {
      const result = translateCapyToolUse({
        toolUse: { toolCallId: "call_search", toolName, args: { pattern: "*.md" } },
        tools: HERMES_TOOLS,
      });
      expect(result.toolCall.function.name).toBe("search_files");
      expect(parseArgs(result)).toEqual({ pattern: "*.md" });
    }
  });

  it("maps search to Grep for Claude Code and search_files for Hermes", () => {
    const claudeResult = translateCapyToolUse({
      toolUse: { toolCallId: "call_search", toolName: "search", args: { query: "capy" } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(claudeResult.toolCall.function.name).toBe("Grep");
    expect(parseArgs(claudeResult)).toEqual({ query: "capy" });

    const hermesResult = translateCapyToolUse({
      toolUse: { toolCallId: "call_search", toolName: "search", args: { query: "capy" } },
      tools: HERMES_TOOLS,
    });
    expect(hermesResult.toolCall.function.name).toBe("search_files");
  });

  it("maps context_scan and workspace_index into the search group", () => {
    const scanResult = translateCapyToolUse({
      toolUse: { toolCallId: "call_scan", toolName: "context_scan", args: { pattern: "**/*" } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(scanResult.toolCall.function.name).toBe("Glob");
    expect(parseArgs(scanResult)).toEqual({ pattern: "**/*" });

    const indexResult = translateCapyToolUse({
      toolUse: { toolCallId: "call_index", toolName: "workspace_index", args: { pattern: "src" } },
      tools: HERMES_TOOLS,
    });
    expect(indexResult.toolCall.function.name).toBe("search_files");
    expect(parseArgs(indexResult)).toEqual({ pattern: "src" });
  });

  it("returns an errorResult when OpenAI tools have no search tool", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_glob", toolName: "glob", args: { pattern: "**/*.js" } },
      tools: OPENAI_TOOLS,
    });
    expect(result.errorResult.content).toBe(
      "Tool glob is not available in this harness. Available tools: bash, read, write, edit, apply_patch"
    );
  });
});

describe("translateCapyToolUse — errors and missing args", () => {
  it("returns an errorResult listing available tools for an unknown tool", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_unknown", toolName: "frobnicate", args: {} },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result).toEqual({
      errorResult: {
        toolCallId: "call_unknown",
        toolName: "frobnicate",
        content:
          "Tool frobnicate is not available in this harness. Available tools: Bash, Read, Write, Edit, Glob, Grep, WebFetch",
      },
    });
  });

  it("uses null toolCallId when missing and handles empty tools", () => {
    const result = translateCapyToolUse({
      toolUse: { toolName: "bash", args: { command: "pwd" } },
      tools: [],
    });
    expect(result).toEqual({
      errorResult: {
        toolCallId: null,
        toolName: "bash",
        content: "Tool bash is not available in this harness. Available tools: ",
      },
    });
  });

  it("does not throw for prototype property names", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_proto", toolName: "constructor", args: {} },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result.errorResult.toolName).toBe("constructor");
  });

  it("treats missing args as an empty object", () => {
    const bashResult = translateCapyToolUse({
      toolUse: { toolCallId: "call_bash", toolName: "bash" },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(bashResult.toolCall.function.arguments).toBe("{}");

    const readResult = translateCapyToolUse({
      toolUse: { toolCallId: "call_read", toolName: "read", args: null },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(readResult.toolCall.function.arguments).toBe("{}");
  });

  it("does not throw when toolUse is missing", () => {
    const result = translateCapyToolUse({ tools: CLAUDE_CODE_TOOLS });
    expect(result.errorResult.toolCallId).toBeNull();
    expect(result.errorResult.content).toContain("is not available in this harness");
  });
});

describe("translateCapyToolUse — harness override", () => {
  it("returns the given harness instead of detecting one", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_bash", toolName: "bash", args: { command: "pwd" } },
      tools: CLAUDE_CODE_TOOLS,
      harness: "hermes",
    });
    expect(result.harness).toBe("hermes");
    expect(result.toolCall.function.name).toBe("Bash");
  });

  it("detects the harness when harness is null", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_read", toolName: "read", args: { path: "a.js" } },
      tools: OPENAI_TOOLS,
      harness: null,
    });
    expect(result.harness).toBe("openai");
  });
});

describe("translateCapyToolUse — workspace path normalization", () => {
  const workspaceRoot = "/workspace/project";

  it("converts an absolute path inside workspaceRoot to a relative path", () => {
    const result = translateCapyToolUse({
      toolUse: {
        toolCallId: "call_read",
        toolName: "read",
        args: { path: "/workspace/project/src/app.js", offset: 1, limit: 5 },
      },
      tools: CLAUDE_CODE_TOOLS,
      workspaceRoot,
    });
    expect(parseArgs(result)).toEqual({ file_path: "src/app.js", offset: 1, limit: 5 });
  });

  it("normalizes write and edit paths for every harness shape", () => {
    const writeResult = translateCapyToolUse({
      toolUse: {
        toolCallId: "call_write",
        toolName: "write",
        args: { path: "/workspace/project/src/out.js", content: "x" },
      },
      tools: CLAUDE_CODE_TOOLS,
      workspaceRoot,
    });
    expect(parseArgs(writeResult)).toEqual({ file_path: "src/out.js", content: "x" });

    const editResult = translateCapyToolUse({
      toolUse: {
        toolCallId: "call_edit",
        toolName: "edit",
        args: { path: "/workspace/project/src/app.js", oldString: "a", newString: "b" },
      },
      tools: OPENAI_TOOLS,
      workspaceRoot,
    });
    expect(parseArgs(editResult)).toEqual({ path: "src/app.js", old_string: "a", new_string: "b" });
  });

  it("normalizes file_path input as well as path", () => {
    const result = translateCapyToolUse({
      toolUse: {
        toolCallId: "call_read",
        toolName: "read",
        args: { file_path: "/workspace/project/src/app.js" },
      },
      tools: HERMES_TOOLS,
      workspaceRoot,
    });
    expect(parseArgs(result)).toEqual({ path: "src/app.js" });
  });

  it("leaves relative paths untouched", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_read", toolName: "read", args: { path: "src/app.js" } },
      tools: CLAUDE_CODE_TOOLS,
      workspaceRoot,
    });
    expect(parseArgs(result)).toEqual({ file_path: "src/app.js" });
  });

  it("leaves absolute paths outside workspaceRoot untouched", () => {
    for (const outside of ["/workspace/other/file.js", "/workspace/project/../other/file.js", "/etc/hosts"]) {
      const result = translateCapyToolUse({
        toolUse: { toolCallId: "call_read", toolName: "read", args: { path: outside } },
        tools: CLAUDE_CODE_TOOLS,
        workspaceRoot,
      });
      expect(parseArgs(result)).toEqual({ file_path: outside });
    }
  });

  it("handles a trailing slash on workspaceRoot and the root path itself", () => {
    const trailing = translateCapyToolUse({
      toolUse: { toolCallId: "call_read", toolName: "read", args: { path: "/workspace/project/src/app.js" } },
      tools: CLAUDE_CODE_TOOLS,
      workspaceRoot: "/workspace/project/",
    });
    expect(parseArgs(trailing)).toEqual({ file_path: "src/app.js" });

    const root = translateCapyToolUse({
      toolUse: { toolCallId: "call_read", toolName: "read", args: { path: "/workspace/project" } },
      tools: CLAUDE_CODE_TOOLS,
      workspaceRoot,
    });
    expect(parseArgs(root)).toEqual({ file_path: "." });
  });

  it("normalizes passthrough search args", () => {
    const result = translateCapyToolUse({
      toolUse: {
        toolCallId: "call_grep",
        toolName: "grep",
        args: { pattern: "foo", path: "/workspace/project/src" },
      },
      tools: CLAUDE_CODE_TOOLS,
      workspaceRoot,
    });
    expect(parseArgs(result)).toEqual({ pattern: "foo", path: "src" });
  });

  it("does not normalize when workspaceRoot is not set", () => {
    const result = translateCapyToolUse({
      toolUse: { toolCallId: "call_read", toolName: "read", args: { path: "/workspace/project/src/app.js" } },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(parseArgs(result)).toEqual({ file_path: "/workspace/project/src/app.js" });
  });
});

describe("toolResultLines", () => {
  const assistantWithCalls = {
    role: "assistant",
    content: null,
    tool_calls: [
      { id: "call_1", type: "function", function: { name: "Bash", arguments: "{}" } },
      { id: "call_2", type: "function", function: { name: "Read", arguments: "{}" } },
    ],
  };

  it("extracts tool messages and looks up names from prior assistant tool_calls", () => {
    const messages = [
      { role: "user", content: "check the repo" },
      assistantWithCalls,
      { role: "tool", tool_call_id: "call_1", content: "ok" },
      { role: "tool", tool_call_id: "call_2", content: "file contents" },
    ];
    expect(toolResultLines(messages)).toEqual([
      { toolCallId: "call_1", name: "Bash", content: "ok" },
      { toolCallId: "call_2", name: "Read", content: "file contents" },
    ]);
  });

  it("prefers message.name over the lookup", () => {
    const messages = [
      assistantWithCalls,
      { role: "tool", tool_call_id: "call_1", name: "CustomName", content: "ok" },
    ];
    expect(toolResultLines(messages)).toEqual([
      { toolCallId: "call_1", name: "CustomName", content: "ok" },
    ]);
  });

  it("joins array content text blocks with newlines", () => {
    const messages = [
      assistantWithCalls,
      {
        role: "tool",
        tool_call_id: "call_2",
        content: [
          { type: "text", text: "line one" },
          { type: "text", text: "line two" },
        ],
      },
    ];
    expect(toolResultLines(messages)).toEqual([
      { toolCallId: "call_2", name: "Read", content: "line one\nline two" },
    ]);
  });

  it("falls back to tool when no name is available", () => {
    const messages = [
      { role: "tool", tool_call_id: "call_missing", content: "orphan" },
      { role: "tool", content: "no id" },
    ];
    expect(toolResultLines(messages)).toEqual([
      { toolCallId: "call_missing", name: "tool", content: "orphan" },
      { toolCallId: null, name: "tool", content: "no id" },
    ]);
  });

  it("only uses assistant tool_calls that precede the tool message", () => {
    const messages = [
      { role: "tool", tool_call_id: "call_1", content: "early" },
      assistantWithCalls,
    ];
    expect(toolResultLines(messages)).toEqual([
      { toolCallId: "call_1", name: "tool", content: "early" },
    ]);
  });

  it("returns an empty array for empty or non-array input", () => {
    expect(toolResultLines([])).toEqual([]);
    expect(toolResultLines()).toEqual([]);
    expect(toolResultLines(null)).toEqual([]);
  });
});

describe("formatToolResultForPrompt", () => {
  it("formats tool results as prompt lines", () => {
    const messages = [
      {
        role: "assistant",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "Bash", arguments: "{}" } },
          { id: "call_2", type: "function", function: { name: "Read", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
      { role: "tool", tool_call_id: "call_2", content: "file contents" },
    ];
    expect(formatToolResultForPrompt(messages)).toBe(
      "Tool result (Bash): ok\nTool result (Read): file contents"
    );
  });

  it("handles array content and explicit names", () => {
    const messages = [
      {
        role: "tool",
        tool_call_id: "call_1",
        name: "WebFetch",
        content: [
          { type: "text", text: "first" },
          { type: "text", text: "second" },
        ],
      },
    ];
    expect(formatToolResultForPrompt(messages)).toBe("Tool result (WebFetch): first\nsecond");
  });

  it("returns an empty string when there are no tool results", () => {
    expect(formatToolResultForPrompt([])).toBe("");
    expect(formatToolResultForPrompt([{ role: "user", content: "hi" }])).toBe("");
    expect(formatToolResultForPrompt()).toBe("");
  });
});

describe("extractCapyExecuteCalls", () => {
  it("extracts tools.capy calls with literal args", () => {
    const calls = extractCapyExecuteCalls(
      'const r = await tools.capy.bash({ command: "fastfetch", timeout: 30 });\nreturn { out: r.output };'
    );
    expect(calls).toEqual([{ toolName: "bash", args: { command: "fastfetch", timeout: 30 } }]);
  });

  it("extracts several calls from Promise.allSettled", () => {
    const code = [
      "const [a, b] = await Promise.allSettled([",
      '  tools.capy.bash({ command: "pwd && ls -la | head -20" }),',
      '  tools.capy.bash({ command: "date && uptime" }),',
      "]);",
      "return { a, b };",
    ].join("\n");
    expect(extractCapyExecuteCalls(code)).toEqual([
      { toolName: "bash", args: { command: "pwd && ls -la | head -20" } },
      { toolName: "bash", args: { command: "date && uptime" } },
    ]);
  });

  it("resolves const declarations, template literals and shorthand args", () => {
    const code = [
      'const path = "/home/alip/.capy/work/toolcall-test/chain.txt";',
      "await tools.capy.bash({ command: `mkdir -p /tmp/x && printf 'a\\n' > ${path}` });",
      "const read1 = await tools.capy.read({ path });",
      "return { len: read1.content.length };",
    ].join("\n");
    expect(extractCapyExecuteCalls(code)).toEqual([
      { toolName: "bash", args: { command: "mkdir -p /tmp/x && printf 'a\n' > /home/alip/.capy/work/toolcall-test/chain.txt" } },
      { toolName: "read", args: { path: "/home/alip/.capy/work/toolcall-test/chain.txt" } },
    ]);
  });

  it("returns an empty list for non-execute code", () => {
    expect(extractCapyExecuteCalls("return 1 + 1;")).toEqual([]);
    expect(extractCapyExecuteCalls("")).toEqual([]);
    expect(extractCapyExecuteCalls(null)).toEqual([]);
  });
});

describe("translateCapyToolUse — execute", () => {
  it("translates tools.capy.bash inside execute to a Bash tool call", () => {
    const result = translateCapyToolUse({
      toolUse: {
        toolCallId: "call_exec",
        toolName: "execute",
        args: {
          code: 'const r = await tools.capy.bash({ command: "fastfetch", timeout: 30 });\nreturn { out: (r.output ?? "").slice(0, 6000) };',
        },
      },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result.harness).toBe("claude-code");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].id).toBe("call_exec");
    expect(result.toolCalls[0].function.name).toBe("Bash");
    expect(JSON.parse(result.toolCalls[0].function.arguments)).toEqual({ command: "fastfetch", timeout: 30000 });
  });

  it("translates every tools.capy call in the execute code", () => {
    const result = translateCapyToolUse({
      toolUse: {
        toolCallId: "call_exec_multi",
        toolName: "execute",
        args: {
          code: [
            "const [a, b] = await Promise.allSettled([",
            '  tools.capy.bash({ command: "pwd" }),',
            '  tools.capy.read({ path: "README.md" }),',
            "]);",
            "return { a, b };",
          ].join("\n"),
        },
      },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result.toolCalls.map((call) => call.function.name)).toEqual(["Bash", "Read"]);
    expect(JSON.parse(result.toolCalls[0].function.arguments)).toEqual({ command: "pwd" });
    expect(JSON.parse(result.toolCalls[1].function.arguments)).toEqual({ file_path: "README.md" });
    expect(result.toolCalls[0].id).toBe("call_exec_multi");
    expect(result.toolCalls[1].id).toMatch(/^call_[0-9a-f]{24}$/);
  });

  it("maps execute calls to OpenAI and Hermes tool names", () => {
    const toolUse = {
      toolCallId: "call_exec_harness",
      toolName: "execute",
      args: { code: 'await tools.capy.bash({ command: "ls" });' },
    };
    const openai = translateCapyToolUse({ toolUse, tools: OPENAI_TOOLS });
    expect(openai.toolCalls[0].function.name).toBe("bash");
    const hermes = translateCapyToolUse({ toolUse, tools: HERMES_TOOLS });
    expect(hermes.toolCalls[0].function.name).toBe("terminal");
  });

  it("returns an error result when execute calls no harness tool", () => {
    const result = translateCapyToolUse({
      toolUse: {
        toolCallId: "call_exec_none",
        toolName: "execute",
        args: { code: "const r = await tools.machine.list({});\nreturn r;" },
      },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result.toolCalls).toBeUndefined();
    expect(result.errorResult.toolName).toBe("execute");
    expect(result.errorResult.content).toContain("Bash");
  });

  it("skips calls whose required args could not be resolved", () => {
    const result = translateCapyToolUse({
      toolUse: {
        toolCallId: "call_exec_unresolved",
        toolName: "execute",
        args: { code: "await tools.capy.bash({ command: someUnknownVar });" },
      },
      tools: CLAUDE_CODE_TOOLS,
    });
    expect(result.toolCalls).toBeUndefined();
    expect(result.errorResult).toBeTruthy();
  });
});
