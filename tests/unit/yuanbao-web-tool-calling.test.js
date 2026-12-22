/**
 * Tencent Yuanbao Web executor — tool-calling + catalogue contract.
 *
 * The web backend speaks one plain-text `prompt` per POST /api/chat/{cid} and
 * answers with an SSE stream of `{"type":"text","msg":...}` / `{"type":"think"}`
 * frames. There is no native tool protocol, so the executor bridges OpenAI
 * `tools[]` through the shared prompt contract and parses the reply back into
 * `tool_calls`. These tests lock the path end to end (stubbed upstream):
 *
 *   • the tool contract is emitted exactly once (chatCore already injects one
 *     for every web-cookie provider — the executor must strip that copy)
 *   • history keeps its chronology: assistant tool_calls / tool results stay
 *     where they happened when the transcript is flattened into `prompt`
 *   • the SSE frames map to OpenAI deltas: text -> content, think -> reasoning
 *   • a `<tool>` block in the answer becomes a real tool_calls response
 *   • a DSML block (DeepSeek-style fallback) is also recovered
 *   • tool_choice none disables the contract, required forces it
 *   • an announced intent with no call triggers exactly one nudge retry
 *   • the model catalogue endpoint returns the four measured ids
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

const { YuanbaoWebExecutor } = await import("../../open-sse/executors/yuanbao-web.js");
const {
  resolveYuanbaoModel,
  messagesToYuanbaoPrompt,
  estimateYuanbaoWebTokens,
  extractYuanbaoCredentials,
  consumeYuanbaoSSE,
} = await import("../../open-sse/executors/yuanbao-web.js");
const {
  buildToolSystemPrompt,
  stripInjectedToolContract,
  buildToolTranscript,
  parseToolCallReply,
} = await import("../../open-sse/executors/deepseekWebToolBridge.js");
const { prepareToolMessages } = await import("../../open-sse/translator/webTools.js");
const { normalizeYuanbaoModelList, parseYuanbaoCookie } = await import("../../open-sse/services/yuanbaoModels.js");

const TOOLS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file from disk",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Run a shell command",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
  },
];

const CREDS = { apiKey: "hy_user=u_test_123; hy_token=t_test_abc" };

function sse(frames) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(`data: ${JSON.stringify(f)}\n\n`));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function answerFrames(text, { thinking = "", chunkSize = 8 } = {}) {
  const frames = [];
  if (thinking) frames.push({ type: "think", content: thinking });
  for (let i = 0; i < text.length; i += chunkSize) {
    frames.push({ type: "text", msg: text.slice(i, i + chunkSize) });
  }
  frames.push({ type: "meta", tokenUsageInfo: { promptTokens: 11, completionTokens: 22, totalTokens: 33 } });
  return frames;
}

let chatBodies = [];
let chatPrompts = [];

function stubUpstream(frames, { nudgeFrames = null } = {}) {
  chatBodies = [];
  chatPrompts = [];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, options = {}) => {
    const u = String(url);
    if (u.includes("/api/agent/model/list")) {
      return new Response(
        JSON.stringify({
          modelList: [
            { chatModelId: "hunyuan_gpt_175B_0404", modelName: "Hy4", modelDesc: "d", subModelList: [{ chatModelId: "hunyuan_t1", modelName: "深度思考", subModelList: [] }] },
            { chatModelId: "deep_seek_v3", modelName: "DeepSeek", modelDesc: "d", subModelList: [{ chatModelId: "deep_seek", modelName: "深度思考", subModelList: [] }] },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("/api/user/agent/conversation/create")) {
      return new Response(JSON.stringify({ id: "cid-1" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/api/user/agent/conversation/v1/clear")) {
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/api/chat/")) {
      const body = JSON.parse(options.body || "{}");
      chatBodies.push(body);
      chatPrompts.push(body.prompt || "");
      const reply = nudgeFrames && chatPrompts.length > 1 ? nudgeFrames : frames;
      return sse(reply);
    }
    return new Response("not found", { status: 404 });
  });
}

async function run(executor, body, { stream = false } = {}) {
  return executor.execute({
    model: body.model,
    body,
    stream,
    credentials: CREDS,
    signal: null,
    log: { info() {}, warn() {}, error() {} },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  chatBodies = [];
  chatPrompts = [];
});

describe("yuanbao-web: prompt contract", () => {
  it("emits exactly one tool contract even though chatCore injected one", () => {
    const body = {
      model: "hunyuan",
      messages: [{ role: "user", content: "hello" }],
      tools: TOOLS,
    };
    const prep = prepareToolMessages(body, body.messages);
    const stripped = stripInjectedToolContract(prep.effectiveMessages);
    const prompt = messagesToYuanbaoPrompt([
      { role: "system", content: buildToolSystemPrompt(TOOLS) },
      ...stripped,
    ]);
    const marker = "The client application provides tools beyond your built-in ones.";
    expect(prompt.split(marker).length - 1).toBe(1);
    expect(prompt).toContain("read_file");
    expect(prompt).toContain("bash");
  });

  it("keeps assistant tool_calls and tool results in place in the flattened prompt", () => {
    const body = {
      model: "hunyuan",
      messages: [
        { role: "user", content: "read README" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } }] },
        { role: "tool", tool_call_id: "c1", name: "read_file", content: "hello world" },
        { role: "user", content: "now run ls" },
      ],
      tools: TOOLS,
    };
    const transcript = buildToolTranscript(body.messages);
    const prompt = messagesToYuanbaoPrompt(transcript);
    const iCall = prompt.indexOf('"name":"read_file"');
    const iResult = prompt.indexOf("Tool Result (read_file)");
    const iLast = prompt.indexOf("now run ls");
    expect(iCall).toBeGreaterThan(-1);
    expect(iResult).toBeGreaterThan(iCall);
    expect(iLast).toBeGreaterThan(iResult);
  });

  it("resolves the measured catalogue ids to their upstream chatModelIds", () => {
    expect(resolveYuanbaoModel("hunyuan").chatModelId).toBe("hunyuan_gpt_175B_0404");
    expect(resolveYuanbaoModel("hunyuan-t1").chatModelId).toBe("hunyuan_t1");
    expect(resolveYuanbaoModel("deepseek-v3").chatModelId).toBe("deep_seek_v3");
    expect(resolveYuanbaoModel("deepseek-r1").chatModelId).toBe("deep_seek");
    expect(resolveYuanbaoModel("deepseek-r1").modelId).toBe("deep_seek_v3");
    expect(resolveYuanbaoModel("deepseek-r1").subModelId).toBe("deep_seek");
    expect(resolveYuanbaoModel("hy4-search").search).toBe(true);
    // passthrough: a raw live catalogue id is sent as-is
    expect(resolveYuanbaoModel("some_future_model").chatModelId).toBe("some_future_model");
  });

  it("estimates CJK at roughly 0.55 tokens/char", () => {
    const t = estimateYuanbaoWebTokens("你好世界");
    expect(t).toBeGreaterThanOrEqual(2);
    expect(t).toBeLessThanOrEqual(4);
    expect(estimateYuanbaoWebTokens("abcdefgh")).toBe(2);
  });
});

describe("yuanbao-web: SSE frame mapping", () => {
  it("maps text frames to content, think frames to reasoning, meta to usage", async () => {
    const stream = sse([
      { type: "think", content: "thinking…" },
      { type: "text", msg: "Hello " },
      { type: "text", msg: "world" },
      { type: "meta", tokenUsageInfo: { promptTokens: 5, completionTokens: 6, totalTokens: 11 } },
    ]).body;
    const events = [];
    const out = await consumeYuanbaoSSE(stream, (k, v) => events.push([k, v]));
    expect(out.text).toBe("Hello world");
    expect(out.thinking).toBe("thinking…");
    expect(out.usage).toEqual({ prompt: 5, completion: 6, total: 11 });
    expect(events.filter(([k]) => k === "content").map(([, v]) => v).join("")).toBe("Hello world");
  });

  it("strips rich-text markers from text frames", async () => {
    const stream = sse([{ type: "text", msg: "foo[](@mark_underline=1)bar[citation:1]" }]).body;
    const out = await consumeYuanbaoSSE(stream);
    expect(out.text).toBe("foobar[1]");
  });

  it("flags an anonymous session that answers meta.requireLogin", async () => {
    const stream = sse([{ type: "meta", requireLogin: true, loginTips: "请登录后使用" }]).body;
    const out = await consumeYuanbaoSSE(stream);
    expect(out.meta?.requireLogin).toBe(true);
  });
});

describe("yuanbao-web: tool calling end to end (stubbed upstream)", () => {
  it("returns finish_reason tool_calls for a <tool> block (non-streaming)", async () => {
    const call = '<tool>{"name": "read_file", "arguments": {"path": "README.md"}}</tool>';
    stubUpstream(answerFrames(`Sure.\n${call}`));
    const executor = new YuanbaoWebExecutor();
    const result = await run(executor, {
      model: "hunyuan",
      messages: [{ role: "user", content: "read README.md" }],
      tools: TOOLS,
    });
    expect(result.response.status).toBe(200);
    const json = await result.response.json();
    expect(json.choices[0].finish_reason).toBe("tool_calls");
    expect(json.choices[0].message.tool_calls[0].function.name).toBe("read_file");
    expect(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments)).toEqual({ path: "README.md" });
    // the contract must be in the prompt once, not twice
    expect(chatPrompts[0].split("The client application provides tools beyond your built-in ones.").length - 1).toBe(1);
  });

  it("recovers a DSML invoke block as a tool call", async () => {
    const dsml = '<｜｜DSML｜｜ invoke name="bash">\n<｜｜DSML｜｜ parameter name="command" string="true">ls -la</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>';
    stubUpstream(answerFrames(dsml));
    const executor = new YuanbaoWebExecutor();
    const result = await run(executor, {
      model: "hunyuan",
      messages: [{ role: "user", content: "list files" }],
      tools: TOOLS,
    });
    const json = await result.response.json();
    expect(json.choices[0].finish_reason).toBe("tool_calls");
    expect(json.choices[0].message.tool_calls[0].function.name).toBe("bash");
    expect(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments)).toEqual({ command: "ls -la" });
  });

  it("streams tool_calls chunks and ends with finish_reason tool_calls", async () => {
    const call = '<tool>{"name": "bash", "arguments": {"command": "echo hi"}}</tool>';
    stubUpstream(answerFrames(call));
    const executor = new YuanbaoWebExecutor();
    const result = await run(
      executor,
      { model: "hunyuan", messages: [{ role: "user", content: "say hi" }], tools: TOOLS },
      { stream: true }
    );
    expect(result.response.headers.get("Content-Type")).toContain("text/event-stream");
    const text = await result.response.text();
    const frames = text
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => l.slice(6))
      .filter((p) => p !== "[DONE]")
      .map((p) => JSON.parse(p));
    const withCalls = frames.filter((f) => f.choices?.[0]?.delta?.tool_calls);
    expect(withCalls.length).toBeGreaterThan(0);
    expect(withCalls[0].choices[0].delta.tool_calls[0].function.name).toBe("bash");
    const finishes = frames.filter((f) => f.choices?.[0]?.finish_reason).map((f) => f.choices[0].finish_reason);
    expect(finishes).toContain("tool_calls");
  });

  it("streams plain text deltas when no tools are offered", async () => {
    stubUpstream(answerFrames("Hello world", { thinking: "hm" }));
    const executor = new YuanbaoWebExecutor();
    const result = await run(
      executor,
      { model: "hunyuan", messages: [{ role: "user", content: "hi" }] },
      { stream: true }
    );
    const text = await result.response.text();
    const content = text
      .split("\n")
      .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
      .map((l) => JSON.parse(l.slice(6)))
      .map((f) => f.choices?.[0]?.delta?.content || "")
      .join("");
    expect(content).toBe("Hello world");
    expect(text).toContain("reasoning_content");
    expect(text).toContain("[DONE]");
  });

  it("nudges once when the model announces an intent but emits no call", async () => {
    const nudge = '<tool>{"name": "read_file", "arguments": {"path": "a.txt"}}</tool>';
    stubUpstream(answerFrames("Let me call read_file now."), { nudgeFrames: answerFrames(nudge) });
    const executor = new YuanbaoWebExecutor();
    const result = await run(executor, {
      model: "hunyuan",
      messages: [{ role: "user", content: "read a.txt" }],
      tools: TOOLS,
    });
    const json = await result.response.json();
    expect(json.choices[0].finish_reason).toBe("tool_calls");
    expect(json.choices[0].message.tool_calls[0].function.name).toBe("read_file");
    expect(chatPrompts.length).toBe(2);
    expect(chatPrompts[1]).toContain("Emit the tool call NOW");
  });

  it("tool_choice none keeps the contract out of the prompt", async () => {
    stubUpstream(answerFrames("plain answer"));
    const executor = new YuanbaoWebExecutor();
    const result = await run(executor, {
      model: "hunyuan",
      messages: [{ role: "user", content: "hi" }],
      tools: TOOLS,
      tool_choice: "none",
    });
    const json = await result.response.json();
    expect(json.choices[0].finish_reason).toBe("stop");
    expect(chatPrompts[0]).not.toContain("The client application provides tools beyond your built-in ones.");
  });

  it("surfaces a 401 23000 create failure as an authentication error", async () => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes("/conversation/create")) {
        return new Response(JSON.stringify({ error: { code: "23000", message: "登录已过期，请重新登录" } }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });
    const executor = new YuanbaoWebExecutor();
    const result = await run(executor, { model: "hunyuan", messages: [{ role: "user", content: "hi" }] });
    expect(result.response.status).toBe(401);
    const json = await result.response.json();
    expect(json.error.message).toContain("hy_token expired");
  });
});

describe("yuanbao-web: catalogue + credential parsing", () => {
  it("flattens modelList + subModelList into four ids", () => {
    const models = normalizeYuanbaoModelList({
      modelList: [
        { chatModelId: "hunyuan_gpt_175B_0404", modelName: "Hy4", subModelList: [{ chatModelId: "hunyuan_t1", modelName: "深度思考", subModelList: [] }] },
        { chatModelId: "deep_seek_v3", modelName: "DeepSeek", subModelList: [{ chatModelId: "deep_seek", modelName: "深度思考", subModelList: [] }] },
      ],
    });
    expect(models.map((m) => m.id)).toEqual(["hunyuan_gpt_175B_0404", "hunyuan_t1", "deep_seek_v3", "deep_seek"]);
    expect(models[0].name).toBe("Hy4");
  });

  it("accepts the cookie header, a JSON blob and a bare user:token pair", () => {
    expect(extractYuanbaoCredentials("hy_source=web; hy_user=U1; hy_token=T1").hyUser).toBe("U1");
    expect(extractYuanbaoCredentials("hy_source=web; hy_user=U1; hy_token=T1").hyToken).toBe("T1");
    expect(extractYuanbaoCredentials(JSON.stringify({ hy_user: "U2", hy_token: "T2" })).hyToken).toBe("T2");
    expect(extractYuanbaoCredentials("U3:T3").hyUser).toBe("U3");
    expect(parseYuanbaoCookie("hy_user=U4; hy_token=T4").agentId).toBe("naQivTmsDa");
  });
});
