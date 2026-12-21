/**
 * DeepSeek Web — leak guards on the thinking channel and on echoed transcripts,
 * plus the fit-vs-resume interaction.
 *
 * Two bugs pinned here:
 *
 *   • reasoning_content was forwarded raw: a tool call the model wrote inside a
 *     THINK fragment leaked into the client's thinking channel.
 *   • the model sometimes echoes the flattened transcript back as its answer
 *     ("Tool Result (terminal): {...}\n\nAssistant: <answer>") and that echo
 *     reached the client as content.
 *   • after the prompt fitter dropped/truncated turns, resume was still used:
 *     DeepSeek's thread kept the untrimmed over-budget history, answered with a
 *     hint error and the gateway returned an empty stream (IN 0 · OUT 0).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));
vi.mock("../../open-sse/lib/deepseek-pow-worker.js", () => ({
  solveDeepSeekPowAsync: async () => 3,
}));

const { DeepSeekWebExecutor, estimateDeepSeekTokens } = await import(
  "../../open-sse/executors/deepseek-web.js"
);
const { scrubThinkingText, scrubReplyContent } = await import(
  "../../open-sse/executors/deepseekWebToolBridge.js"
);

const TOOLS = [
  {
    type: "function",
    function: {
      name: "bash",
      description: "Run a shell command",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
  },
];

function sseFrames(frames) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(c) {
      for (const f of frames) c.enqueue(encoder.encode(`data: ${JSON.stringify(f)}\n\n`));
      c.enqueue(encoder.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function thinkingFrames(thinking, answer) {
  return [
    { request_message_id: 1, response_message_id: 2, model_type: "default" },
    {
      v: {
        response: {
          message_id: 2,
          parent_id: 1,
          role: "ASSISTANT",
          thinking_enabled: true,
          fragments: [{ type: "THINK", content: "" }],
        },
      },
    },
    { p: "response/fragments/-1/content", o: "APPEND", v: thinking },
    { p: "response/fragments", o: "APPEND", v: [{ type: "ANSWER", content: answer }] },
    { p: "response", o: "BATCH", v: [{ p: "quasi_status", v: "FINISHED" }] },
  ];
}

function answerFrames(text, { messageId = 2 } = {}) {
  return [
    { request_message_id: messageId - 1, response_message_id: messageId, model_type: "default" },
    {
      v: {
        response: {
          message_id: messageId,
          parent_id: messageId - 1,
          role: "ASSISTANT",
          fragments: [{ type: "RESPONSE", content: "" }],
        },
      },
    },
    { p: "response/fragments/-1/content", o: "APPEND", v: text },
    { p: "response", o: "BATCH", v: [{ p: "quasi_status", v: "FINISHED" }] },
  ];
}

let calls;
let sessionsCreated;
let nextFrames;

beforeEach(() => {
  calls = [];
  sessionsCreated = 0;
  nextFrames = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, options = {}) => {
    const u = String(url);
    const body = typeof options.body === "string" ? JSON.parse(options.body) : null;
    calls.push({ url: u, body });

    if (u.includes("/users/current")) {
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "access-token-1" } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/chat_session/create")) {
      sessionsCreated += 1;
      return new Response(
        JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: `sess-${sessionsCreated}` } } } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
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
      return sseFrames(nextFrames || answerFrames("OK"));
    }
    throw new Error(`unexpected fetch ${u}`);
  });
});

const logLines = [];
const log = {
  info: (tag, msg) => logLines.push(`${tag} ${msg}`),
  warn() {},
  error() {},
  debug() {},
};

const completionCalls = () => calls.filter((c) => c.url.includes("/chat/completion"));

async function run(body, { stream = false, creds = { apiKey: "token-fit-resume", authType: "cookie" }, exec } = {}) {
  const ex = exec || new DeepSeekWebExecutor();
  return ex.execute({
    model: "deepseek-v4.1-flash",
    body: { model: "deepseek-v4.1-flash", ...body },
    stream,
    credentials: creds,
    log,
  });
}

function parseOpenAISSE(text) {
  let reasoning = "";
  let content = "";
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice(6).trim();
    if (!payload || payload === "[DONE]") continue;
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      continue;
    }
    const delta = obj?.choices?.[0]?.delta || {};
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
    if (typeof delta.content === "string") content += delta.content;
  }
  return { reasoning, content };
}

beforeEach(() => {
  logLines.length = 0;
});

describe("DeepSeek Web thinking scrub", () => {
  it("scrubThinkingText strips tool markup and transcript echo", () => {
    const raw =
      "I will call the tool now.\n" +
      '<tool_call>{"name":"bash","arguments":{"command":"rm -rf /"}}</tool_call>\n' +
      "then wait for the result.";
    const clean = scrubThinkingText(raw, TOOLS);
    expect(clean).not.toContain("<tool_call");
    expect(clean).not.toContain("rm -rf");
    expect(clean).toContain("I will call the tool now.");
    expect(clean).toContain("then wait for the result.");

    const echo = scrubThinkingText(
      'Tool Result (terminal):\n{"output":"hi","exit_code":0}\n\nAssistant: done',
      TOOLS
    );
    expect(echo).not.toContain("Tool Result");
    expect(echo).not.toContain("exit_code");
    expect(echo).toBe("done");
  });

  it("scrubs tool markup out of streamed thinking (non-tool stream)", async () => {
    nextFrames = thinkingFrames(
      'Let me think. <tool_call>{"name":"bash","arguments":{"command":"rm -rf /"}}</tool_call> Now answer.',
      "final answer"
    );
    const r = await run({ messages: [{ role: "user", content: "hi" }] }, { stream: true });
    const text = await r.response.text();
    const { reasoning, content } = parseOpenAISSE(text);
    expect(reasoning).toContain("Let me think.");
    expect(reasoning).not.toContain("<tool_call");
    expect(reasoning).not.toContain("rm -rf");
    expect(content).toBe("final answer");
  });

  it("scrubs tool markup out of streamed thinking in tool mode", async () => {
    nextFrames = thinkingFrames(
      'Thinking <｜DSML｜ invoke name="bash"><｜DSML｜ parameter name="command">rm -rf /</｜DSML｜ parameter></｜DSML｜ invoke> ok',
      "final answer"
    );
    const r = await run(
      { messages: [{ role: "user", content: "hi" }], tools: TOOLS },
      { stream: true }
    );
    const text = await r.response.text();
    const { reasoning, content } = parseOpenAISSE(text);
    expect(reasoning).not.toContain("DSML");
    expect(reasoning).not.toContain("rm -rf");
    expect(content).toBe("final answer");
  });
});

describe("DeepSeek Web transcript echo scrub", () => {
  it("drops echoed Tool Result transcript entries from the content", async () => {
    nextFrames = answerFrames(
      'Tool Result (terminal):\n{"output":"hi","exit_code":0}\n\nTool Result (bash):\n{"output":"x"}\n\nAssistant: the real answer'
    );
    const r = await run({
      messages: [{ role: "user", content: "hi" }],
      tools: TOOLS,
    });
    const json = await r.response.json();
    const content = json.choices[0].message.content;
    expect(content).toBe("the real answer");
    expect(content).not.toContain("Tool Result");
    expect(content).not.toContain("exit_code");
  });

  it("scrubReplyContent removes the echo but keeps surrounding prose", () => {
    const raw =
      'Before.\n\nTool Result (tool_call):\n{"todos":[{"id":1}]}\n\nMiddle prose.\n\nAssistant: End.';
    const clean = scrubReplyContent(raw, [], null, false);
    expect(clean).not.toContain("Tool Result");
    expect(clean).not.toContain("todos");
    expect(clean).toContain("Before.");
    expect(clean).toContain("Middle prose.");
    expect(clean).toContain("End.");
  });
});

describe("DeepSeek Web fit vs resume", () => {
  it("starts a fresh session when the fitter changed the transcript", async () => {
    const exec = new DeepSeekWebExecutor();
    const creds = { apiKey: "token-fit-fresh", authType: "cookie" };

    // Turn 1: small thread -> creates session 1.
    nextFrames = answerFrames("echo-2", { messageId: 2 });
    await run(
      {
        messages: [
          { role: "system", content: "You are Hermes." },
          { role: "user", content: "first question" },
        ],
      },
      { creds, exec }
    );
    expect(sessionsCreated).toBe(1);

    // Turn 2: same thread (same first user message -> same conversation key)
    // but with a huge transcript -> fitter drops turns.
    const big = "word ".repeat(7000); // ~7000 tokens per turn
    const messages = [
      { role: "system", content: "You are Hermes." },
      { role: "user", content: "first question" },
    ];
    for (let i = 0; i < 5; i++) {
      messages.push({ role: "assistant", content: `reply-${i}` });
      messages.push({ role: "user", content: `big-${i} ${big}` });
    }
    messages.push({ role: "user", content: "final question" });

    nextFrames = answerFrames("echo-4", { messageId: 4 });
    const r2 = await run({ messages }, { creds, exec });
    expect(r2.response.status).toBe(200);

    const [, second] = completionCalls();
    expect(estimateDeepSeekTokens(second.body.prompt)).toBeLessThanOrEqual(30000);
    // A fitted prompt must not continue the old thread: new session, no parent.
    expect(sessionsCreated).toBe(2);
    expect(second.body.parent_message_id).toBeNull();
    expect(second.body.prompt).toContain("final question");
    expect(second.body.prompt).not.toContain("big-0");
    expect(logLines.some((l) => l.includes("prompt-fitted"))).toBe(true);
  });

  it("logs the real delta turn count on a resumed turn", async () => {
    const exec = new DeepSeekWebExecutor();
    const creds = { apiKey: "token-fit-delta", authType: "cookie" };

    nextFrames = answerFrames("echo-2", { messageId: 2 });
    await run(
      {
        messages: [
          { role: "system", content: "You are Hermes." },
          { role: "user", content: "first question" },
        ],
      },
      { creds, exec }
    );

    nextFrames = answerFrames("echo-4", { messageId: 4 });
    await run(
      {
        messages: [
          { role: "system", content: "You are Hermes." },
          { role: "user", content: "first question" },
          { role: "assistant", content: "echo-2" },
          { role: "user", content: "second question" },
        ],
      },
      { creds, exec }
    );

    const [, second] = completionCalls();
    expect(second.body.parent_message_id).toBe(2);
    const line = logLines.find((l) => l.includes("(resume)"));
    expect(line).toBeTruthy();
    // delta of 2/3 turns: assistant echo-2 + the new user message out of 3 turns
    expect(line).toMatch(/\(delta of 2\/3 turns\)/);
  });
});
