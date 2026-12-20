/**
 * DeepSeek Web — tool-call reply parsing across every dialect + no-leak contract.
 *
 * Field failures these lock (Hermes multi-turn test, Claude Code):
 *   • DSML `invoke` with `string="true"` on an ARRAY parameter (tasks/todos):
 *     the value must become a real array, not a JSON string. The client
 *     validates its own schema ("write_file: 'content' must be a string, got
 *     dict" was the mirror image: a dict where a string was declared).
 *   • A bundle `<DSML invoke name="tool_call"><DSML parameter name="calls">[…]`
 *     must expand into the declared calls, not surface as a call named
 *     `tool_call` with a nested payload.
 *   • A reply that mixes a valid call with an unbound sibling block, or with a
 *     stray argument array, must keep the valid call and leak NOTHING.
 *   • Raw newlines / unescaped quotes inside a code argument, CDATA with the
 *     split `]]>` escape, and a truncated invoke (no closing tag).
 *   • Announced intent ("Let me call delegate_task now.") is detected so the
 *     executor retries once with a nudge.
 */
import { describe, it, expect } from "vitest";
import {
  parseToolCallReply,
  looksLikeUnexecutedIntent,
} from "../../open-sse/executors/deepseekWebToolBridge.js";

const FW = "\uFF5C";

const TOOLS = [
  {
    type: "function",
    function: {
      name: "delegate_task",
      parameters: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            items: {
              type: "object",
              properties: {
                goal: { type: "string" },
                context: { type: "string" },
                output_schema: { type: "object" },
              },
              required: ["goal"],
            },
          },
        },
        required: ["tasks"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "terminal",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "todo_list",
      parameters: {
        type: "object",
        properties: { todos: { type: "array", items: { type: "object" } } },
        required: ["todos"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "execute_code",
      parameters: {
        type: "object",
        properties: { code: { type: "string" } },
        required: ["code"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "tool_call",
      parameters: {
        type: "object",
        properties: { calls: { type: "array" } },
        required: ["calls"],
      },
    },
  },
];

const names = (r) => r.calls.map((c) => c.name);

describe("DeepSeek Web reply parsing — types", () => {
  it("coerces an array parameter that arrived as a string (DSML string=true)", () => {
    const raw =
      `<${FW}DSML${FW} invoke name="delegate_task">` +
      `<${FW}DSML${FW} parameter name="tasks" string="true">` +
      `[{"goal":"g","context":"c","output_schema":{"type":"object","properties":{"a":{"type":"string"}}}}]` +
      `</${FW}DSML${FW} parameter></${FW}DSML${FW} invoke>`;
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r)).toEqual(["delegate_task"]);
    expect(Array.isArray(r.calls[0].arguments.tasks)).toBe(true);
    expect(r.calls[0].arguments.tasks[0].goal).toBe("g");
    expect(r.calls[0].arguments.tasks[0].output_schema.properties.a.type).toBe("string");
    expect(r.content).toBe("");
  });

  it("coerces an object argument into a string when the schema declares string", () => {
    const raw = '<tool>{"name":"write_file","arguments":{"path":"/tmp/x","content":{"a":1}}}</tool>';
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r)).toEqual(["write_file"]);
    expect(typeof r.calls[0].arguments.content).toBe("string");
    expect(r.calls[0].arguments.content).toBe('{"a":1}');
  });

  it("keeps a string argument a string even when it looks like JSON (content)", () => {
    const raw =
      `<${FW}DSML${FW} calls>\n<${FW}DSML${FW} invoke name="write_file">\n` +
      `<${FW}DSML${FW} parameter name="path" string="true">/tmp/x.json</${FW}DSML${FW} parameter>\n` +
      `<${FW}DSML${FW} parameter name="content" string="true">{"a":1}</${FW}DSML${FW} parameter>\n` +
      `</${FW}DSML${FW} invoke>\n</${FW}DSML${FW} calls>`;
    const r = parseToolCallReply(raw, TOOLS);
    expect(typeof r.calls[0].arguments.content).toBe("string");
    expect(r.calls[0].arguments.content).toBe('{"a":1}');
  });

  it("repairs raw newlines inside a multi-line code argument", () => {
    const raw = '<tool>{"name":"write_file","arguments":{"path":"/tmp/x.py","content":"import os\nprint("hi")\n"}}</tool>';
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r)).toEqual(["write_file"]);
    expect(r.calls[0].arguments.content).toContain("import os");
    expect(r.calls[0].arguments.content).toContain('print("hi")');
  });

  it("recovers unescaped quotes inside a code argument", () => {
    const raw =
      `<${FW}DSML${FW} invoke name="write_file">` +
      `<${FW}DSML${FW} parameter name="path" string="true">/tmp/a.py</${FW}DSML${FW} parameter>` +
      `<${FW}DSML${FW} parameter name="content" string="true">rows = [{"a": 1}]</${FW}DSML${FW} parameter>` +
      `</${FW}DSML${FW} invoke>`;
    const r = parseToolCallReply(raw, TOOLS);
    expect(r.calls[0].arguments.content).toBe('rows = [{"a": 1}]');
  });

  it("decodes CDATA including the split ]]> escape", () => {
    const raw =
      `<${FW}DSML${FW} invoke name="terminal"><${FW}DSML${FW} parameter name="command" string="true">` +
      `<![CDATA[echo "a" && echo "]]]]><![CDATA[>"]]>` +
      `</${FW}DSML${FW} parameter></${FW}DSML${FW} invoke>`;
    const r = parseToolCallReply(raw, TOOLS);
    expect(r.calls[0].arguments.command).toBe('echo "a" && echo "]]>"');
  });

  it("accepts arguments written as siblings of name", () => {
    const raw = '{"name":"write_file","path":"/tmp/y","content":"hello"}';
    const r = parseToolCallReply(raw, TOOLS);
    expect(r.calls[0].arguments).toEqual({ path: "/tmp/y", content: "hello" });
  });
});

describe("DeepSeek Web reply parsing — bundles, dialects, truncation", () => {
  it("expands a tool_call bundle into the declared calls", () => {
    const raw =
      `<${FW}DSML${FW} calls><${FW}DSML${FW} invoke name="tool_call">` +
      `<${FW}DSML${FW} parameter name="calls" string="true">` +
      `[{"name":"todo_list","arguments":{"todos":[{"id":"t1","status":"completed"}]}},` +
      `{"name":"delegate_task","arguments":{"tasks":[{"goal":"g","context":"c","output_schema":{"type":"object"}}]}}]` +
      `</${FW}DSML${FW} parameter></${FW}DSML${FW} invoke></${FW}DSML${FW} calls>`;
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r)).toEqual(["todo_list", "delegate_task"]);
    expect(r.calls[0].arguments.todos[0].id).toBe("t1");
    expect(r.calls[1].arguments.tasks[0].goal).toBe("g");
    expect(r.content).toBe("");
  });

  it("parses a truncated invoke with no closing tag", () => {
    const raw = `<${FW}DSML${FW} invoke name="terminal"><${FW}DSML${FW} parameter name="command" string="true">ls -la`;
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r)).toEqual(["terminal"]);
    expect(r.calls[0].arguments.command).toBe("ls -la");
    expect(r.content).toBe("");
  });

  it("reads calls from two different dialects in one reply", () => {
    const raw =
      `Sure.\n<tool>{"name":"terminal","arguments":{"command":"date"}}</tool>\n` +
      `<${FW}DSML${FW} invoke name="todo_list"><${FW}DSML${FW} parameter name="todos">[]</${FW}DSML${FW} parameter></${FW}DSML${FW} invoke>`;
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r).sort()).toEqual(["terminal", "todo_list"]);
    expect(r.content).toBe("Sure.");
  });

  it("repairs a fuzzy name and drops an undeclared one", () => {
    const raw =
      '<tool>{"name":"readFile","arguments":{"path":"a"}}</tool>' +
      '<tool>{"name":"nonexistent_tool","arguments":{"x":1}}</tool>';
    const r = parseToolCallReply(raw, [
      { type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } },
    ]);
    expect(names(r)).toEqual(["read_file"]);
    expect(r.dropped).toContain("nonexistent_tool");
  });
});

describe("DeepSeek Web reply parsing — wrapped arguments and XML-tag calls", () => {
  it("unwraps a double-wrapped arguments envelope", () => {
    const raw = '<tool>{"name":"execute_code","arguments":{"arguments":{"code":"print(1)"}}}</tool>';
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r)).toEqual(["execute_code"]);
    expect(r.calls[0].arguments).toEqual({ code: "print(1)" });
    expect(r.content).toBe("");
  });

  it("unwraps a string-wrapped arguments envelope", () => {
    const raw = '<tool>{"name":"terminal","arguments":"{\\"arguments\\":{\\"command\\":\\"ls\\"}}"}</tool>';
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r)).toEqual(["terminal"]);
    expect(r.calls[0].arguments).toEqual({ command: "ls" });
  });

  it("expands a tool_call bundle whose arguments are double-wrapped", () => {
    const raw =
      '<tool>{"name":"tool_call","arguments":{"arguments":{"calls":[{"name":"todo_list","arguments":' +
      '{"merge":true,"todos":[{"content":"x","id":"t6","status":"completed"}]}}]}}}</tool>';
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r)).toEqual(["todo_list"]);
    expect(r.calls[0].arguments).toEqual({ merge: true, todos: [{ content: "x", id: "t6", status: "completed" }] });
    expect(r.content).toBe("");
  });

  it("parses the XML-tag dialect <toolname attr=\"…\">body</toolname>", () => {
    const raw =
      'Retry: argumen sebelumnya terbungkus string.\n\n' +
      '<execute_code code="import hashlib\nprint(\'hello\')"></execute_code>\n' +
      '<terminal command="date -Is; sha256sum a b"></terminal>\n';
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r)).toEqual(["execute_code", "terminal"]);
    expect(r.calls[0].arguments.code).toBe("import hashlib\nprint('hello')");
    expect(r.calls[1].arguments.command).toBe("date -Is; sha256sum a b");
    expect(r.content).toBe("Retry: argumen sebelumnya terbungkus string.");
  });

  it("uses the element body for a single-property tool and scrubs it", () => {
    const raw = '<execute_code>print(2+2)</execute_code>';
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r)).toEqual(["execute_code"]);
    expect(r.calls[0].arguments).toEqual({ code: "print(2+2)" });
    expect(r.content).toBe("");
  });

  it("scrubs an XML-tag call whose name is not declared", () => {
    const raw = '<unknown_tool code="x">print(1)</unknown_tool>\nDone.';
    const r = parseToolCallReply(raw, TOOLS);
    expect(r.calls).toEqual([]);
    expect(r.content).toContain("Done.");
  });
});

describe("DeepSeek Web reply parsing — nothing leaks into content", () => {
  it("expands a declared tool_call bundle next to a plain call, leaking nothing", () => {
    const raw =
      `I'll do both.\n<${FW}DSML${FW} invoke name="todo_list"><${FW}DSML${FW} parameter name="todos">[{"id":"t1"}]</${FW}DSML${FW} parameter></${FW}DSML${FW} invoke>\n` +
      `<${FW}DSML${FW} invoke name="tool_call"><${FW}DSML${FW} parameter name="calls">[{"name":"delegate_task","arguments":{"tasks":[{"goal":"g"}]}}]</${FW}DSML${FW} parameter></${FW}DSML${FW} invoke>`;
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r)).toEqual(["todo_list", "delegate_task"]);
    expect(r.calls[1].arguments.tasks[0].goal).toBe("g");
    expect(r.content).toBe("I'll do both.");
    expect(r.content).not.toContain("goal");
    expect(r.content).not.toContain("DSML");
  });

  it("drops an undeclared tool_call bundle but still scrubs its payload", () => {
    // Claude Code's catalogue has no `tool_call` bridge tool.
    const catalogue = TOOLS.filter((t) => t.function.name !== "tool_call");
    const raw =
      `I'll do both.\n<${FW}DSML${FW} invoke name="todo_list"><${FW}DSML${FW} parameter name="todos">[{"id":"t1"}]</${FW}DSML${FW} parameter></${FW}DSML${FW} invoke>\n` +
      `<${FW}DSML${FW} invoke name="tool_call"><${FW}DSML${FW} parameter name="calls">[{"name":"delegate_task","arguments":{"tasks":[{"goal":"g"}]}}]</${FW}DSML${FW} parameter></${FW}DSML${FW} invoke>`;
    const r = parseToolCallReply(raw, catalogue);
    expect(names(r)).toEqual(["todo_list"]);
    expect(r.dropped).toContain("tool_call");
    expect(r.content).toBe("I'll do both.");
    expect(r.content).not.toContain("goal");
  });

  it("drops a stray argument array printed after the call", () => {
    const raw =
      `Let me do both.\n<${FW}DSML${FW} invoke name="todo_list"><${FW}DSML${FW} parameter name="todos">[{"id":"t1"}]</${FW}DSML${FW} parameter></${FW}DSML${FW} invoke>\n` +
      `[{"goal":"Compute digest","context":"Read file","output_schema":{"type":"object","properties":{"count":{"type":"integer"}}}}]`;
    const r = parseToolCallReply(raw, TOOLS);
    expect(names(r)).toEqual(["todo_list"]);
    expect(r.content).toBe("Let me do both.");
  });

  it("never leaks DSML parameter values when no call binds", () => {
    const raw = `<${FW}DSML${FW} parameter name="names">["todo_list"]</${FW}DSML${FW} parameter>\nnormal answer`;
    const r = parseToolCallReply(raw, TOOLS);
    expect(r.calls).toEqual([]);
    expect(r.content).not.toContain("todo_list");
    expect(r.content).toContain("normal answer");
  });

  it("leaves ordinary prose untouched", () => {
    const r = parseToolCallReply("Here is the answer: 42.", TOOLS);
    expect(r.calls).toEqual([]);
    expect(r.content).toBe("Here is the answer: 42.");
  });
});

describe("DeepSeek Web announced-intent detection", () => {
  it("flags a reply that announces a call and stops", () => {
    expect(looksLikeUnexecutedIntent("Let me call delegate_task now.")).toBe(true);
    expect(looksLikeUnexecutedIntent("I'll check the repo and then reply.")).toBe(true);
  });

  it("does not flag an answer that already carries a result", () => {
    expect(looksLikeUnexecutedIntent("The total is 42.")).toBe(false);
    expect(looksLikeUnexecutedIntent("")).toBe(false);
    expect(
      looksLikeUnexecutedIntent(
        "I checked the file and the count is 6, sum is 238, mean 39.6667 — the largest entry is foxtrot with value 67."
      )
    ).toBe(false);
  });

  it("does not flag a reply that already carries tool markup", () => {
    expect(looksLikeUnexecutedIntent(`Let me call it. <${FW}DSML${FW} invoke name="terminal">`)).toBe(false);
  });
});
