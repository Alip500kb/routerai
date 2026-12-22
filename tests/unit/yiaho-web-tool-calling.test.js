/**
 * Yiaho Web executor — tool-calling + session contract.
 *
 * The upstream is a WordPress AI Engine (MWAI) chatbot: one JSON POST to
 * /wp-json/mwai-ui/v1/chats/submit carrying a single `newMessage` string, and
 * an SSE stream of {"type":"live"} deltas closed by {"type":"end"}. No native
 * tools[], so the executor bridges OpenAI `tools[]` through the shared prompt
 * contract and parses the reply back into tool_calls.
 *
 * What is locked here (all measured live on 2026-12-22):
 *   • session bootstrap: POST start_session answers 307 + o2s-chl, the repeat
 *     answers 200 {sessionId, restNonce}; the nonce + both cookies are sent on
 *     submit, and a 401/503 re-mints the session
 *   • the "new conversation" rate limit (500 Trop de nouvelles conversations)
 *     rotates the chatId and retries
 *   • the SSE frames map to OpenAI deltas: live -> content, end -> final reply
 *   • a <tool> block in the answer becomes a real tool_calls response
 *   • the tool contract is emitted exactly once (chatCore injects one for every
 *     provider id ending in "-web" — the executor strips that copy)
 *   • a transcript flattens with assistant tool_calls / tool results in place
 *   • the botId catalogue resolves the measured five ids and passes through a
 *     raw botId
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

const { YiahoWebExecutor, resolveYiahoBot, messagesToYiahoPrompt, consumeYiahoSSE, resetYiahoSession } =
  await import("../../open-sse/executors/yiaho-web.js");
const {
  buildToolSystemPrompt,
  stripInjectedToolContract,
  buildToolTranscript,
  parseToolCallReply,
} = await import("../../open-sse/executors/deepseekWebToolBridge.js");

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
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function answerFrames(text, { chunkSize = 12 } = {}) {
  const frames = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    frames.push({ type: "live", data: text.slice(i, i + chunkSize) });
  }
  frames.push({
    type: "end",
    data: JSON.stringify({
      success: true,
      reply: text,
      usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 },
      responseId: "resp-1",
    }),
  });
  return frames;
}

/** First call: 307 + o2s-chl. Second: 200 session. */
function sessionCalls() {
  return [
    new Response("", {
      status: 307,
      headers: { "set-cookie": "o2s-chl=abc123; Path=/; HttpOnly", location: "/wp-json/mwai/v1/start_session" },
    }),
    new Response(
      JSON.stringify({ success: true, sessionId: "sess-1", restNonce: "a5a0aa0cbd" }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": "mwai_session_id=sess-1; Path=/; HttpOnly",
        },
      }
    ),
  ];
}

beforeEach(() => {
  fetchMock.mockReset();
  resetYiahoSession();
});

describe("yiaho-web session bootstrap", () => {
  it("mints the WAF cookie then the MWAI session and sends nonce + cookies on submit", async () => {
    fetchMock
      .mockResolvedValueOnce(sessionCalls()[0])
      .mockResolvedValueOnce(sessionCalls()[1])
      .mockResolvedValueOnce(sse(answerFrames("Bonjour")));

    const exec = new YiahoWebExecutor();
    const out = await exec.execute({
      model: "deepseek",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [startUrl, startOpts] = fetchMock.mock.calls[0];
    expect(startUrl).toContain("/wp-json/mwai/v1/start_session");
    expect(startOpts.redirect).toBe("manual");

    const [submitUrl, submitOpts] = fetchMock.mock.calls[2];
    expect(submitUrl).toContain("/wp-json/mwai-ui/v1/chats/submit");
    expect(submitOpts.headers["X-WP-Nonce"]).toBe("a5a0aa0cbd");
    expect(submitOpts.headers.Cookie).toContain("o2s-chl=abc123");
    expect(submitOpts.headers.Cookie).toContain("mwai_session_id=sess-1");
    const body = JSON.parse(submitOpts.body);
    expect(body.botId).toBe("deepseek");
    expect(body.contextId).toBe(16169);
    expect(body.session).toBe("sess-1");
    expect(body.newMessage).toBe("User: hi");
    expect(body.stream).toBe(true);

    const json = await out.response.json();
    expect(json.choices[0].message.content).toBe("Bonjour");
  });

  it("re-mints the session when submit answers 401 rest_forbidden", async () => {
    fetchMock
      .mockResolvedValueOnce(sessionCalls()[0])
      .mockResolvedValueOnce(sessionCalls()[1])
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: "rest_forbidden" }), { status: 401, headers: { "content-type": "application/json" } })
      )
      .mockResolvedValueOnce(sessionCalls()[0])
      .mockResolvedValueOnce(sessionCalls()[1])
      .mockResolvedValueOnce(sse(answerFrames("ok")));

    const exec = new YiahoWebExecutor();
    const out = await exec.execute({
      model: "deepseek",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
    });
    expect(out.response.status).toBe(200);
    expect(fetchMock.mock.calls.filter(([u]) => u.includes("start_session")).length).toBe(4);
  });

  it("retries the SAME chatId after the new-conversation limit (never mints a new one)", async () => {
    fetchMock
      .mockResolvedValueOnce(sessionCalls()[0])
      .mockResolvedValueOnce(sessionCalls()[1])
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: false, message: "Trop de nouvelles conversations ouvertes en peu de temps." }), {
          status: 500,
          headers: { "content-type": "application/json" },
        })
      )
      .mockResolvedValueOnce(sse(answerFrames("ok")));

    const exec = new YiahoWebExecutor();
    const out = await exec.execute({
      model: "deepseek",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
    });
    expect(out.response.status).toBe(200);
    const submitBodies = fetchMock.mock.calls
      .filter(([u]) => u.includes("chats/submit"))
      .map(([, o]) => JSON.parse(o.body));
    expect(submitBodies.length).toBe(2);
    // The site counts NEW conversations: the retry must reuse the id.
    expect(submitBodies[0].chatId).toBe(submitBodies[1].chatId);
  });

  it("treats a 200 SSE error frame with the limit message as a retryable rate limit", async () => {
    const limitFrame = sse([
      { type: "error", data: "Trop de nouvelles conversations ouvertes en peu de temps.", overLimit: false },
    ]);
    fetchMock
      .mockResolvedValueOnce(sessionCalls()[0])
      .mockResolvedValueOnce(sessionCalls()[1])
      .mockResolvedValueOnce(limitFrame)
      .mockResolvedValueOnce(sse(answerFrames("after backoff")));

    const exec = new YiahoWebExecutor();
    const out = await exec.execute({
      model: "deepseek",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
    });
    const json = await out.response.json();
    expect(json.choices[0].message.content).toBe("after backoff");
  });
});

describe("yiaho-web tool bridge", () => {
  it("turns a <tool> block in the reply into tool_calls", async () => {
    const reply = '<tool>{"name": "bash", "arguments": {"command": "ls -la /tmp"}, "_nonce": "x"}</tool>';
    fetchMock
      .mockResolvedValueOnce(sessionCalls()[0])
      .mockResolvedValueOnce(sessionCalls()[1])
      .mockResolvedValueOnce(sse(answerFrames(reply)));

    const exec = new YiahoWebExecutor();
    const out = await exec.execute({
      model: "deepseek",
      body: { messages: [{ role: "user", content: "list /tmp" }], tools: TOOLS },
      stream: false,
    });
    const json = await out.response.json();
    expect(json.choices[0].finish_reason).toBe("tool_calls");
    expect(json.choices[0].message.tool_calls[0].function.name).toBe("bash");
    expect(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments)).toEqual({ command: "ls -la /tmp" });

    // the prompt carried the contract exactly once
    const prompt = JSON.parse(fetchMock.mock.calls[2][1].body).newMessage;
    expect(prompt.split("The client application provides tools beyond your built-in ones").length - 1).toBe(1);
  });

  it("strips the contract chatCore injected for a -web provider and keeps one", () => {
    const injected = buildToolSystemPrompt(TOOLS, { toolChoice: "auto" });
    const messages = [
      { role: "system", content: injected },
      { role: "system", content: "You are a careful agent." },
      { role: "user", content: "read /etc/hosts" },
    ];
    const stripped = stripInjectedToolContract(messages);
    expect(stripped.length).toBe(2);
    expect(stripped[0].content).toBe("You are a careful agent.");
  });

  it("keeps assistant tool_calls and tool results in place in the transcript", () => {
    const transcript = buildToolTranscript([
      { role: "user", content: "read /tmp/a" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"/tmp/a"}' } }],
      },
      { role: "tool", tool_call_id: "c1", name: "read_file", content: "hello" },
      { role: "user", content: "thanks" },
    ]);
    expect(transcript.map((t) => t.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(transcript[1].content).toContain("<tool>");
    expect(transcript[2].name).toBe("read_file");
    const prompt = messagesToYiahoPrompt(transcript);
    expect(prompt).toContain("Tool Result (read_file):");
    expect(prompt.indexOf("User: read /tmp/a")).toBeLessThan(prompt.indexOf("Tool Result (read_file):"));
  });

  it("parses a tool reply with the shared parser", () => {
    const parsed = parseToolCallReply('Sure.\n<tool>{"name":"read_file","arguments":{"path":"/x"}}</tool>', TOOLS);
    expect(parsed.calls.length).toBe(1);
    expect(parsed.calls[0].name).toBe("read_file");
    expect(parsed.calls[0].arguments).toEqual({ path: "/x" });
  });

  it("streams tool_calls as deltas in tool mode", async () => {
    const reply = '<tool>{"name": "bash", "arguments": {"command": "pwd"}}</tool>';
    fetchMock
      .mockResolvedValueOnce(sessionCalls()[0])
      .mockResolvedValueOnce(sessionCalls()[1])
      .mockResolvedValueOnce(sse(answerFrames(reply)));

    const exec = new YiahoWebExecutor();
    const out = await exec.execute({
      model: "deepseek",
      body: { messages: [{ role: "user", content: "where am i" }], tools: TOOLS },
      stream: true,
    });
    const text = await out.response.text();
    expect(text).toContain('"tool_calls"');
    expect(text).toContain("bash");
    expect(text).toContain("data: [DONE]");
  });

  it("streams plain content deltas when no tools were sent", async () => {
    fetchMock
      .mockResolvedValueOnce(sessionCalls()[0])
      .mockResolvedValueOnce(sessionCalls()[1])
      .mockResolvedValueOnce(sse(answerFrames("Hello there friend")));

    const exec = new YiahoWebExecutor();
    const out = await exec.execute({
      model: "deepseek",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: true,
    });
    const text = await out.response.text();
    expect(text).toContain("Hello");
    expect(text).toContain('"finish_reason":"stop"');
  });
});

describe("yiaho-web catalogue", () => {
  it("resolves the five measured botIds and passes a raw botId through", () => {
    expect(resolveYiahoBot("deepseek")).toMatchObject({ botId: "deepseek", contextId: 16169 });
    expect(resolveYiahoBot("gpt-6-luna")).toMatchObject({ botId: "chatbot-gpt-5-6", contextId: 8440 });
    expect(resolveYiahoBot("gpt-5-6")).toMatchObject({ botId: "chatbot-gpt-5-6", contextId: 15103 });
    expect(resolveYiahoBot("chatgpt-5-agi")).toMatchObject({ botId: "CHATGPT-AGI", contextId: 5609 });
    expect(resolveYiahoBot("grok-4")).toMatchObject({ botId: "Grok4", contextId: 7826 });
    expect(resolveYiahoBot("SomeFutureBot")).toMatchObject({ botId: "SomeFutureBot", contextId: null });
  });

  it("reads the live/end SSE frames and reports the usage", async () => {
    const stream = sse(answerFrames("abcdefghijklmnop", { chunkSize: 4 })).body;
    const consumed = await consumeYiahoSSE(stream);
    expect(consumed.text).toBe("abcdefghijklmnop");
    expect(consumed.usage.prompt_tokens).toBe(500);
    expect(consumed.responseId).toBe("resp-1");
  });

  it("surfaces an error frame", async () => {
    const stream = sse([{ type: "error", data: "Quota dépassé", overLimit: true }]).body;
    const consumed = await consumeYiahoSSE(stream);
    expect(consumed.errorFrame.message).toContain("Quota");
    expect(consumed.errorFrame.overLimit).toBe(true);
  });
});

describe("yiaho-web prompt budget (measured 8000-char upstream cap)", () => {
  it("shrinks the tool contract before dropping turns", async () => {
    const { fitYiahoPrompt, buildTinyToolContract } = await import("../../open-sse/executors/yiaho-web.js");
    const { buildToolSystemPrompt } = await import("../../open-sse/executors/deepseekWebToolBridge.js");
    const { messagesToYiahoPrompt } = await import("../../open-sse/executors/yiaho-web.js");

    // 10 tools with long descriptions: the catalogue alone blows past 8000 chars
    const many = Array.from({ length: 10 }, (_, i) => ({
      type: "function",
      function: {
        name: `tool_${i}`,
        description: "A long description ".repeat(40),
        parameters: { type: "object", properties: { arg: { type: "string" } }, required: ["arg"] },
      },
    }));
    const contract = buildToolSystemPrompt(many, { toolChoice: "auto" });
    expect(contract.length).toBeGreaterThan(7600);
    const tiny = buildTinyToolContract(many, "auto");
    expect(tiny.length).toBeLessThan(2000);
    expect(tiny).toContain("tool_0(arg)");

    const transcript = [{ role: "user", content: "do the thing" }];
    const buildPrompt = (c, turns) => messagesToYiahoPrompt([{ role: "system", content: c }, ...turns]);
    const fit = fitYiahoPrompt({
      buildPrompt,
      transcript,
      contract,
      tools: many,
      toolChoice: "auto",
      toolMode: true,
      budget: 7600,
    });
    expect(fit.prompt.length).toBeLessThanOrEqual(7600);
    expect(fit.trimmed).toBe(true);
    expect(fit.stage).toMatch(/contract-/);
    expect(fit.transcript.length).toBe(1); // no turn lost
  });

  it("drops the oldest turns when the transcript itself is too long", async () => {
    const { fitYiahoPrompt } = await import("../../open-sse/executors/yiaho-web.js");
    const { messagesToYiahoPrompt } = await import("../../open-sse/executors/yiaho-web.js");
    const transcript = [
      { role: "user", content: "old ".repeat(2000) },
      { role: "assistant", content: "old answer ".repeat(1500) },
      { role: "user", content: "latest question" },
    ];
    const buildPrompt = (c, turns) => messagesToYiahoPrompt(turns);
    const fit = fitYiahoPrompt({ buildPrompt, transcript, contract: "", tools: [], toolChoice: "auto", toolMode: false, budget: 7600 });
    expect(fit.prompt.length).toBeLessThanOrEqual(7600);
    expect(fit.prompt).toContain("latest question");
    expect(fit.stage).toBe("drop-turns");
  });

  it("never sends more than the 8000-char cap even for a huge single message", async () => {
    const { fitYiahoPrompt } = await import("../../open-sse/executors/yiaho-web.js");
    const { messagesToYiahoPrompt } = await import("../../open-sse/executors/yiaho-web.js");
    const transcript = [{ role: "user", content: "x".repeat(50000) }];
    const buildPrompt = (c, turns) => messagesToYiahoPrompt(turns);
    const fit = fitYiahoPrompt({ buildPrompt, transcript, contract: "", tools: [], toolChoice: "auto", toolMode: false, budget: 7600 });
    expect(fit.prompt.length).toBeLessThanOrEqual(7600);
    expect(fit.stage).toBe("trim-bodies");
  });
});
