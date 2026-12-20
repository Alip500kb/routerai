/**
 * DeepSeek Web — prompt budget fitting, upstream limit error, DSML leak guard.
 *
 * DeepSeek chat rejects a prompt over ~32k tokens with an SSE `event: hint`
 * frame ("Content is too long...", finish_reason input_exceeds_limit) and sends
 * no content; the gateway used to forward that as an EMPTY STREAM. These tests
 * pin the three behaviours that keep Claude Code / Hermes usable:
 *
 *   • estimateDeepSeekTokens counts words/punctuation/CJK without a tokenizer
 *   • an over-budget prompt is fitted (compact tool contract -> drop old turns
 *     -> truncate large bodies) before it is sent
 *   • the upstream `hint` error is surfaced as a real error, never an empty
 *     stream (streaming and non-streaming)
 *   • DSML `<...DSML... invoke>` blocks without the `calls` wrapper are parsed
 *     as tool calls and their parameter values do not leak into content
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
const { parseDsmlToolCalls } = await import("../../open-sse/utils/dsmlToolCalls.js");

function sseText(text) {
  const body =
    `event: ready\ndata: ${JSON.stringify({ request_message_id: 1, response_message_id: 2, model_type: "default" })}\n\n` +
    `data: ${JSON.stringify({ v: { response: { message_id: 2, parent_id: 1, fragments: [{ type: "RESPONSE", content: "" }] } } })}\n\n` +
    `data: ${JSON.stringify({ p: "response/fragments/-1/content", o: "APPEND", v: text })}\n\n` +
    `data: ${JSON.stringify({ p: "response", o: "BATCH", v: [{ p: "quasi_status", v: "FINISHED" }] })}\n\n` +
    `data: [DONE]\n\n`;
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(body));
        c.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

function sseHint() {
  const body =
    `event: ready\ndata: ${JSON.stringify({ request_message_id: 1, response_message_id: 2, model_type: "default" })}\n\n` +
    `event: hint\ndata: ${JSON.stringify({ type: "error", content: "Content is too long. Please shorten it and try again.", clear_response: true, finish_reason: "input_exceeds_limit" })}\n\n` +
    `event: close\ndata: ${JSON.stringify({ click_behavior: "none", auto_resume: false })}\n\n`;
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(body));
        c.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

let calls;
let answerMode;

beforeEach(() => {
  calls = [];
  answerMode = "ok";
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, options = {}) => {
    const u = String(url);
    const isJson = typeof options.body === "string";
    const body = isJson && options.body ? JSON.parse(options.body) : null;
    calls.push({ url: u, body });

    if (u.includes("/users/current")) {
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "access-token-1" } } }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/chat/create_pow_challenge")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: { biz_data: { challenge: {
            algorithm: "DeepSeekHashV1", challenge: "a".repeat(64), salt: "salt", difficulty: 10,
            expire_at: 9999999999, signature: "sig", target_path: body?.target_path || "/api/v0/chat/completion",
          } } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("/chat_session/create")) {
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "sess-1" } } } }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/chat_session/delete")) {
      return new Response(JSON.stringify({ code: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/chat/completion")) {
      return answerMode === "hint" ? sseHint() : sseText("OK");
    }
    throw new Error(`unexpected fetch ${u}`);
  });
});

const log = { info() {}, warn() {}, error() {}, debug() {} };
const completionCalls = () => calls.filter((c) => c.url.includes("/chat/completion"));

async function run(body, { stream = false } = {}) {
  const exec = new DeepSeekWebExecutor();
  const result = await exec.execute({
    model: "deepseek-v4.1-flash",
    body: { model: "deepseek-v4.1-flash", ...body },
    stream,
    credentials: { apiKey: "token-limit-test", authType: "cookie" },
    log,
  });
  return result;
}

describe("DeepSeek Web prompt budget", () => {
  it("estimateDeepSeekTokens counts words, punctuation and CJK sensibly", () => {
    expect(estimateDeepSeekTokens("")).toBe(0);
    // "word " repeated: ~1 token per word (measured boundary was 32,766 words)
    const word = estimateDeepSeekTokens("word ".repeat(1000));
    expect(word).toBeGreaterThanOrEqual(950);
    expect(word).toBeLessThanOrEqual(1100);
    // CJK weighted per character
    expect(estimateDeepSeekTokens("这是一个中文句子用于测试长度限制。".repeat(10))).toBeGreaterThan(50);
    expect(estimateDeepSeekTokens("x")).toBe(1);
  });

  it("fits an over-budget prompt under the budget by compacting the tool contract", async () => {
    const tools = Array.from({ length: 40 }, (_, i) => ({
      type: "function",
      function: {
        name: `tool_${i}`,
        description: "word ".repeat(900), // ~900 tokens per tool -> 36k total
        parameters: { type: "object", properties: { a: { type: "string", description: "x ".repeat(200) } } },
      },
    }));
    const result = await run({
      tools,
      messages: [{ role: "user", content: "hello" }],
    });
    expect(result.response.status).toBe(200);
    const [completion] = completionCalls();
    expect(completion).toBeTruthy();
    expect(estimateDeepSeekTokens(completion.body.prompt)).toBeLessThanOrEqual(30000);
    // compact contract keeps the tool names and marks clipped descriptions
    expect(completion.body.prompt).toContain("tool_0");
    expect(completion.body.prompt).toContain("…");
  });

  it("drops the oldest conversation turns when the transcript alone is too big", async () => {
    const big = "word ".repeat(8000); // ~8000 tokens
    const messages = [];
    for (let i = 0; i < 6; i++) {
      messages.push({ role: "user", content: `turn-${i} ${big}` });
      messages.push({ role: "assistant", content: `reply-${i}` });
    }
    messages.push({ role: "user", content: "final question" });
    const result = await run({ messages });
    expect(result.response.status).toBe(200);
    const [completion] = completionCalls();
    expect(estimateDeepSeekTokens(completion.body.prompt)).toBeLessThanOrEqual(30000);
    expect(completion.body.prompt).toContain("final question");
    // oldest turn must be the one dropped
    expect(completion.body.prompt).not.toContain("turn-0");
  });

  it("surfaces the upstream hint error instead of an empty stream (non-stream)", async () => {
    answerMode = "hint";
    const result = await run({ messages: [{ role: "user", content: "hello" }] });
    expect(result.response.status).toBe(400);
    const json = await result.response.json();
    expect(String(json.error.message)).toContain("Content is too long");
    expect(json.error.code).toBe("input_exceeds_limit");
  });

  it("surfaces the upstream hint error in a streamed response", async () => {
    answerMode = "hint";
    const result = await run({ messages: [{ role: "user", content: "hello" }] }, { stream: true });
    const text = await result.response.text();
    expect(text).toContain("input_exceeds_limit");
    expect(text).toContain("Content is too long");
    expect(text.trim().endsWith("[DONE]")).toBe(true);
  });
});

describe("DeepSeek Web DSML leak guard", () => {
  it("parses bare DSML invoke blocks (no calls wrapper) as tool calls", () => {
    const FW = "\uFF5C";
    const raw =
      `<${FW}DSML${FW} invoke name="tool_describe">\n` +
      `<${FW}DSML${FW} parameter name="names" string="true">["todo_list","session_search"]</${FW}DSML${FW} parameter>\n` +
      `</${FW}DSML${FW} invoke>\n` +
      `<${FW}DSML${FW} invoke name="read_file">\n` +
      `<${FW}DSML${FW} parameter name="path" string="true">/tmp/a.py</${FW}DSML${FW} parameter>\n` +
      `</${FW}DSML${FW} invoke>`;
    const r = parseDsmlToolCalls(raw);
    expect(r.toolCalls.map((c) => c.function.name)).toEqual(["tool_describe", "read_file"]);
    expect(JSON.parse(r.toolCalls[0].function.arguments).names).toEqual(["todo_list", "session_search"]);
    expect(r.content).toBe("");
  });

  it("does not leak DSML parameter values as content when no call binds", () => {
    const FW = "\uFF5C";
    const raw =
      `<${FW}DSML${FW} parameter name="names">["todo_list"]</${FW}DSML${FW} parameter>\n` +
      `normal answer`;
    const r = parseDsmlToolCalls(raw);
    expect(r.toolCalls).toEqual([]);
    expect(r.content).not.toContain("todo_list");
    expect(r.content).toContain("normal answer");
  });
});
