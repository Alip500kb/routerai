/**
 * DeepSeek Web executor — tool-calling contract.
 *
 * The web backend only speaks plain text, so the executor bridges OpenAI
 * `tools[]` through a prompt contract and parses the model's reply back into
 * `tool_calls`. These tests lock the whole path end-to-end (stubbed upstream):
 *
 *   • one tool contract in the prompt (chatCore already injects one for
 *     web-cookie providers — the executor must not ship a second copy)
 *   • history keeps its chronology (assistant tool_calls / tool results stay
 *     where they happened instead of being appended after the last turn)
 *   • the transport marker `FINISHED` never leaks into `content`
 *   • thinking fragments stream live while the answer is buffered
 *   • fuzzy tool names are resolved back onto the requested schema
 *   • tool_choice none/required are honoured
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));
vi.mock("../../open-sse/lib/deepseek-pow-worker.js", () => ({
  solveDeepSeekPowAsync: async () => 3,
}));

const { DeepSeekWebExecutor } = await import("../../open-sse/executors/deepseek-web.js");
const { messagesToPrompt } = await import("../../open-sse/executors/deepseek-web.js");
const {
  buildToolTranscript,
  stripInjectedToolContract,
  resolveToolChoice,
  buildToolSystemPrompt,
  parseToolCallReply,
} = await import("../../open-sse/executors/deepseekWebToolBridge.js");
const { prepareToolMessages } = await import("../../open-sse/translator/webTools.js");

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

function answerFrames(text, { thinking = false, chunkSize = 8 } = {}) {
  const frames = [{ v: { response: { thinking_enabled: thinking, fragments: [] } } }];
  if (thinking) {
    frames.push({ p: "response/fragments", o: "APPEND", v: [{ type: "THINK", content: "Thinking it over." }] });
  }
  frames.push({ p: "response/fragments", o: "APPEND", v: [{ type: "ANSWER", content: "" }] });
  for (let i = 0; i < text.length; i += chunkSize) {
    frames.push({ p: "response/fragments", o: "APPEND", v: [{ type: "ANSWER", content: text.slice(i, i + chunkSize) }] });
  }
  frames.push({ p: "response/status", o: "SET", v: "FINISHED" });
  return frames;
}

let completionPayload = null;

function stubUpstream(frames) {
  completionPayload = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, options = {}) => {
    const u = String(url);
    if (u.includes("/users/current")) {
      return new Response(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: { token: "access-token-1" } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/chat_session/create")) {
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "sess-1" } } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/chat/create_pow_challenge")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            biz_data: {
              challenge: {
                algorithm: "DeepSeekHashV1",
                challenge: "a".repeat(64),
                salt: "salt",
                difficulty: 10,
                expire_at: 9999999999,
                signature: "sig",
                target_path: "/api/v0/chat/completion",
              },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("/chat_session/delete")) {
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/chat/completion")) {
      completionPayload = JSON.parse(options.body);
      return sse(frames);
    }
    throw new Error(`unexpected fetch ${u}`);
  });
}

function parseSSE(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice(6).trim();
    if (payload === "[DONE]") {
      out.push({ done: true });
      continue;
    }
    out.push(JSON.parse(payload));
  }
  return out;
}

function deltas(chunks) {
  return chunks.filter((c) => !c.done).map((c) => c.choices[0].delta);
}

const baseHistory = () => [
  { role: "system", content: "You are Hermes, a helpful agent." },
  { role: "user", content: "Read README.md." },
  {
    role: "assistant",
    content: "Reading it.",
    tool_calls: [{ id: "call_abc", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } }],
  },
  { role: "tool", tool_call_id: "call_abc", name: "read_file", content: "# X Router\nA gateway." },
  { role: "user", content: "Now summarize it." },
];

async function run({ frames, body, stream = true }) {
  stubUpstream(frames);
  const exec = new DeepSeekWebExecutor();
  return exec.execute({
    model: "deepseek-v4.1-flash",
    body,
    stream,
    credentials: { apiKey: "fake-user-token", authType: "cookie" },
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
}

beforeEach(() => {
  completionPayload = null;
});

describe("DeepSeek Web tool calling", () => {
  it("streams an OpenAI tool_call for a <tool> reply and ends with finish_reason tool_calls", async () => {
    const result = await run({
      frames: answerFrames('<tool>{"name":"read_file","arguments":{"path":"README.md"}}</tool>'),
      body: { model: "deepseek-v4.1-flash", messages: baseHistory(), stream: true, tools: TOOLS },
    });

    expect(result.response.status).toBe(200);
    const chunks = parseSSE(await result.response.text());
    const d = deltas(chunks);
    expect(d[0]).toEqual({ role: "assistant", content: "" });
    const toolDelta = d.find((x) => x.tool_calls);
    expect(toolDelta.tool_calls[0]).toMatchObject({
      index: 0,
      type: "function",
      function: { name: "read_file", arguments: '{"path":"README.md"}' },
    });
    expect(chunks.filter((c) => !c.done).at(-1).choices[0].finish_reason).toBe("tool_calls");
    expect(chunks.at(-1)).toEqual({ done: true });
    // No transport marker leaked into any content delta.
    for (const delta of d) {
      if (typeof delta.content === "string") expect(delta.content).not.toContain("FINISHED");
    }
  });

  it("parses DSML tool calls and keeps the markup out of content", async () => {
    const dsml =
      '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="read_file">\n' +
      '<｜｜DSML｜｜ parameter name="path" string="true">README.md</｜｜DSML｜｜ parameter>\n' +
      "</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>";
    const result = await run({
      frames: answerFrames(dsml),
      body: { model: "deepseek-v4.1-flash", messages: baseHistory(), stream: true, tools: TOOLS },
    });

    const d = deltas(parseSSE(await result.response.text()));
    const toolDelta = d.find((x) => x.tool_calls);
    expect(toolDelta.tool_calls[0].function.name).toBe("read_file");
    expect(JSON.parse(toolDelta.tool_calls[0].function.arguments)).toEqual({ path: "README.md" });
    for (const delta of d) {
      if (typeof delta.content === "string") expect(delta.content).not.toContain("DSML");
    }
  });

  it("answers normally (finish_reason stop) when the model calls no tool", async () => {
    const result = await run({
      frames: answerFrames("It is a local AI routing gateway."),
      body: { model: "deepseek-v4.1-flash", messages: baseHistory(), stream: true, tools: TOOLS },
    });

    const chunks = parseSSE(await result.response.text());
    const d = deltas(chunks);
    const text = d.map((x) => x.content || "").join("");
    expect(text).toBe("It is a local AI routing gateway.");
    expect(text).not.toContain("FINISHED");
    expect(chunks.filter((c) => !c.done).at(-1).choices[0].finish_reason).toBe("stop");
  });

  it("forwards thinking fragments live while the answer is buffered", async () => {
    const result = await run({
      frames: answerFrames('<tool>{"name":"bash","arguments":{"command":"ls"}}</tool>', { thinking: true }),
      body: { model: "deepseek-v4.1-reasoner", messages: baseHistory(), stream: true, tools: TOOLS },
    });

    const d = deltas(parseSSE(await result.response.text()));
    const thinkingIdx = d.findIndex((x) => typeof x.reasoning_content === "string");
    const toolIdx = d.findIndex((x) => x.tool_calls);
    expect(thinkingIdx).toBeGreaterThanOrEqual(0);
    expect(d[thinkingIdx].reasoning_content).toContain("Thinking it over.");
    expect(toolIdx).toBeGreaterThan(thinkingIdx);
    // The buffered answer must not re-send the reasoning a second time.
    expect(d.filter((x) => x.reasoning_content).length).toBe(1);
    // ...nor leak the thinking text into the answer content.
    for (const delta of d) {
      if (typeof delta.content === "string") expect(delta.content).not.toContain("Thinking it over.");
    }
  });

  it("returns an OpenAI chat.completion for non-streaming tool calls", async () => {
    const result = await run({
      frames: answerFrames('<tool>{"name":"read_file","arguments":{"path":"README.md"}}</tool>'),
      body: { model: "deepseek-v4.1-flash", messages: baseHistory(), stream: false, tools: TOOLS },
      stream: false,
    });

    const json = await result.response.json();
    expect(json.object).toBe("chat.completion");
    expect(json.choices[0].finish_reason).toBe("tool_calls");
    expect(json.choices[0].message.tool_calls[0]).toMatchObject({
      type: "function",
      function: { name: "read_file", arguments: '{"path":"README.md"}' },
    });
  });

  it("returns plain non-streaming content without the FINISHED marker", async () => {
    const result = await run({
      frames: answerFrames("Just an answer."),
      body: { model: "deepseek-v4.1-flash", messages: baseHistory(), stream: false, tools: TOOLS },
      stream: false,
    });

    const json = await result.response.json();
    expect(json.choices[0].finish_reason).toBe("stop");
    expect(json.choices[0].message.content).toBe("Just an answer.");
  });

  it("emits every call of a parallel batch with distinct indexes", async () => {
    const result = await run({
      frames: answerFrames(
        '<tool>{"name":"read_file","arguments":{"path":"a.txt"}}</tool>\n' +
          '<tool>{"name":"read_file","arguments":{"path":"b.txt"}}</tool>'
      ),
      body: { model: "deepseek-v4.1-flash", messages: baseHistory(), stream: true, tools: TOOLS },
    });

    const d = deltas(parseSSE(await result.response.text()));
    const calls = d.filter((x) => x.tool_calls).map((x) => x.tool_calls[0]);
    expect(calls.map((c) => c.index)).toEqual([0, 1]);
    expect(calls.map((c) => JSON.parse(c.function.arguments).path)).toEqual(["a.txt", "b.txt"]);
  });

  it("resolves a fuzzy tool name onto the requested schema", async () => {
    const result = await run({
      frames: answerFrames('<tool>{"name":"readFile","arguments":{"path":"README.md"}}</tool>'),
      body: { model: "deepseek-v4.1-flash", messages: baseHistory(), stream: true, tools: TOOLS },
    });

    const d = deltas(parseSSE(await result.response.text()));
    expect(d.find((x) => x.tool_calls).tool_calls[0].function.name).toBe("read_file");
  });

  it("honours tool_choice: none (tools are not advertised, no call is parsed)", async () => {
    const result = await run({
      frames: answerFrames('<tool>{"name":"read_file","arguments":{"path":"README.md"}}</tool>'),
      body: {
        model: "deepseek-v4.1-flash",
        messages: baseHistory(),
        stream: true,
        tools: TOOLS,
        tool_choice: "none",
      },
    });

    expect(completionPayload.prompt).not.toContain("Available tools:");
    const d = deltas(parseSSE(await result.response.text()));
    expect(d.some((x) => x.tool_calls)).toBe(false);
  });

  it("honours tool_choice: required by telling the model it must call a tool", async () => {
    await run({
      frames: answerFrames('<tool>{"name":"bash","arguments":{"command":"ls"}}</tool>'),
      body: {
        model: "deepseek-v4.1-flash",
        messages: baseHistory(),
        stream: true,
        tools: TOOLS,
        tool_choice: "required",
      },
    });

    expect(completionPayload.prompt).toMatch(/MUST call at least one of the client tools/);
  });
});

describe("DeepSeek Web prompt assembly", () => {
  it("keeps tool_calls and tool results in chronological order", async () => {
    await run({
      frames: answerFrames("ok"),
      body: { model: "deepseek-v4.1-flash", messages: baseHistory(), stream: true, tools: TOOLS },
    });

    const prompt = completionPayload.prompt;
    const order = [
      "User: Read README.md.",
      "Assistant: Reading it.",
      '<tool>{"name":"read_file","arguments":{"path":"README.md"}}</tool>',
      "Tool Result (read_file):",
      "User: Now summarize it.",
    ].map((s) => prompt.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("ships exactly one tool contract even when chatCore already injected one", async () => {
    const messages = baseHistory();
    const body = { model: "deepseek-v4.1-flash", messages, stream: true, tools: TOOLS };
    const prep = prepareToolMessages(body, messages);
    expect(prep.hasTools).toBe(true);
    body.messages = prep.effectiveMessages; // chatCore's web-cookie injection

    await run({ frames: answerFrames("ok"), body });

    const prompt = completionPayload.prompt;
    const contractHits = prompt.split("The client application provides tools beyond your built-in ones.").length - 1;
    expect(contractHits).toBe(1);
    expect(prompt).not.toContain("[Client protocol reminder:");
  });

  it("treats reasoning_effort: none as an opt-out of thinking", async () => {
    await run({
      frames: answerFrames("ok"),
      body: {
        model: "deepseek-v4.1-flash",
        messages: baseHistory(),
        stream: true,
        tools: TOOLS,
        reasoning_effort: "none",
      },
    });

    expect(completionPayload.thinking_enabled).toBe(false);
  });

  it("stripInjectedToolContract removes the contract and its reminder only", () => {
    const messages = [
      { role: "system", content: "real system" },
      { role: "system", content: "The client application provides tools beyond your built-in ones. ..." },
      { role: "user", content: "hello\n\n[Client protocol reminder: the client-tool contract is active.]" },
    ];
    const out = stripInjectedToolContract(messages);
    expect(out).toHaveLength(2);
    expect(out[0].content).toBe("real system");
    expect(out[1].content).toBe("hello");
  });

  it("buildToolTranscript renders tool_calls and results in place", () => {
    const transcript = buildToolTranscript(baseHistory());
    expect(transcript.map((t) => t.role)).toEqual(["system", "user", "assistant", "assistant", "tool", "user"]);
    expect(transcript[3].content).toBe('<tool>{"name":"read_file","arguments":{"path":"README.md"}}</tool>');
    expect(transcript[4]).toMatchObject({ role: "tool", name: "read_file" });
  });

  it("messagesToPrompt does not open the transcript on an orphaned tool result", () => {
    const prompt = messagesToPrompt(
      [
        { role: "user", content: "one" },
        { role: "assistant", content: "two" },
        { role: "tool", name: "read_file", content: "result" },
      ],
      1
    );
    expect(prompt).toContain("Assistant: two");
    expect(prompt).toContain("Tool Result (read_file):");
  });

  it("resolveToolChoice normalizes the OpenAI shapes", () => {
    expect(resolveToolChoice({ tool_choice: "none" })).toBe("none");
    expect(resolveToolChoice({ tool_choice: "required" })).toBe("required");
    expect(resolveToolChoice({ tool_choice: { type: "function", function: { name: "bash" } } })).toEqual({ name: "bash" });
    expect(resolveToolChoice({})).toBe("auto");
  });

  it("buildToolSystemPrompt appends the forced-call instruction only when asked", () => {
    expect(buildToolSystemPrompt(TOOLS)).not.toContain("MUST call");
    expect(buildToolSystemPrompt(TOOLS, { toolChoice: "required" })).toContain("MUST call");
    expect(buildToolSystemPrompt(TOOLS, { toolChoice: { name: "bash" } })).toContain('MUST call the client tool "bash"');
  });

  it("parseToolCallReply keeps a resolvable call even when the model garbles the nonce", () => {
    const parsed = parseToolCallReply(
      '<tool>{"name":"read_file","arguments":{"path":"README.md"},"_nonce":"wrong"}</tool>',
      TOOLS
    );
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("read_file");
    expect(parsed.content).not.toContain("<tool>");
  });
});
