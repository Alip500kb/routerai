/**
 * DeepSeek Web executor — session continuity (chat-like upstream traffic).
 *
 * A real browser keeps one chat_session per thread, continues from the last
 * assistant message id, and never deletes the thread. These tests lock that:
 *
 *   • no fake Cookie header, locale/version headers match the web client
 *   • turn 1 creates a session; turn 2 reuses it and sends parent_message_id
 *   • only the new tail of the transcript goes on the wire on a resumed turn
 *   • a different conversation gets its own session
 *   • persistSession:false restores create+delete per turn
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));
vi.mock("../../open-sse/lib/deepseek-pow-worker.js", () => ({
  solveDeepSeekPowAsync: async () => 3,
}));

const { DeepSeekWebExecutor, deriveConversationKey } = await import(
  "../../open-sse/executors/deepseek-web.js"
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

// DeepSeek's real frame order: id header first, then the snapshot, then the text.
function answerFrames(text, { messageId = 2 } = {}) {
  return [
    { request_message_id: messageId - 1, response_message_id: messageId, model_type: "default" },
    { v: { response: { message_id: messageId, parent_id: messageId - 1, role: "ASSISTANT", fragments: [{ type: "RESPONSE", content: "" }] } } },
    { p: "response/fragments/-1/content", o: "APPEND", v: text },
    { p: "response", o: "BATCH", v: [{ p: "quasi_status", v: "FINISHED" }] },
  ];
}

let calls;
let sessionsCreated;

function stubUpstream({ messageId = 2 } = {}) {
  calls = [];
  sessionsCreated = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, options = {}) => {
    const u = String(url);
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url: u, headers: options.headers || {}, body });

    if (u.includes("/users/current")) {
      return new Response(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: { token: "access-token-1" } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/chat_session/create")) {
      sessionsCreated += 1;
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: `sess-${sessionsCreated}` } } } }), {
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
      return sse(answerFrames(`echo-${messageId}`, { messageId }));
    }
    throw new Error(`unexpected fetch ${u}`);
  });
}

const completionCalls = () => calls.filter((c) => c.url.includes("/chat/completion"));
const deleteCalls = () => calls.filter((c) => c.url.includes("/chat_session/delete"));

function makeExecutor() {
  return new DeepSeekWebExecutor();
}

function history(thread, extra = []) {
  return [
    { role: "system", content: `You are Hermes. thread=${thread}` },
    { role: "user", content: `first question of ${thread}` },
    ...extra,
  ];
}

beforeEach(() => {
  stubUpstream();
});

describe("DeepSeek Web session continuity", () => {
  it("sends the web client's header set and no fabricated Cookie", async () => {
    const exec = makeExecutor();
    await exec.execute({
      model: "deepseek-v4.1-flash",
      body: { model: "deepseek-v4.1-flash", messages: history("a"), stream: false },
      stream: false,
      credentials: { apiKey: "user-token-hdr", authType: "cookie" },
      log: { info() {}, warn() {}, error() {}, debug() {} },
    });

    const [call] = completionCalls();
    expect(call.headers.Cookie).toBeUndefined();
    expect(call.headers["X-Client-Locale"]).toBe("en_US");
    expect(call.headers["X-App-Version"]).toBe("2.0.0");
    expect(call.headers["X-Client-Version"]).toBe("2.0.0");
    expect(call.headers["X-Client-Timezone-Offset"]).toBe(String(new Date().getTimezoneOffset() * -60));
    expect(call.headers["Sec-Fetch-Site"]).toBe("same-origin");
    expect(call.headers["Sec-Fetch-Mode"]).toBe("cors");
    expect(call.headers["sec-ch-ua-platform"]).toBe('"macOS"');
    expect(call.body.action).toBeNull();
    expect(call.body.model_type).toBe("default");
  });

  it("creates one session per conversation and reuses it on the next turn", async () => {
    const exec = makeExecutor();
    const creds = { apiKey: "user-token-reuse", authType: "cookie" };

    await exec.execute({
      model: "deepseek-v4.1-flash",
      body: { model: "deepseek-v4.1-flash", messages: history("a"), stream: false },
      stream: false,
      credentials: creds,
      log: { info() {}, warn() {}, error() {}, debug() {} },
    });
    expect(sessionsCreated).toBe(1);
    const first = completionCalls()[0];
    expect(first.body.chat_session_id).toBe("sess-1");
    expect(first.body.parent_message_id).toBeNull();
    expect(deleteCalls()).toHaveLength(0);

    // Second turn of the same thread: the assistant reply is now in history.
    await exec.execute({
      model: "deepseek-v4.1-flash",
      body: {
        model: "deepseek-v4.1-flash",
        messages: [
          ...history("a"),
          { role: "assistant", content: "echo-2" },
          { role: "user", content: "second question" },
        ],
        stream: false,
      },
      stream: false,
      credentials: creds,
      log: { info() {}, warn() {}, error() {}, debug() {} },
    });

    expect(sessionsCreated).toBe(1); // still one session
    const second = completionCalls()[1];
    expect(second.body.chat_session_id).toBe("sess-1");
    expect(second.body.parent_message_id).toBe(2); // the assistant message id
    expect(second.body.model_type).toBeUndefined(); // resumed thread keeps its model
    expect(deleteCalls()).toHaveLength(0);
  });

  it("sends only the new tail on a resumed turn, with the system prompt", async () => {
    const exec = makeExecutor();
    const creds = { apiKey: "user-token-tail", authType: "cookie" };
    const log = { info() {}, warn() {}, error() {}, debug() {} };

    await exec.execute({
      model: "deepseek-v4.1-flash",
      body: { model: "deepseek-v4.1-flash", messages: history("b"), stream: false },
      stream: false,
      credentials: creds,
      log,
    });
    await exec.execute({
      model: "deepseek-v4.1-flash",
      body: {
        model: "deepseek-v4.1-flash",
        messages: [
          ...history("b"),
          { role: "assistant", content: "echo-2" },
          { role: "user", content: "second question" },
        ],
        stream: false,
      },
      stream: false,
      credentials: creds,
      log,
    });

    const second = completionCalls()[1];
    expect(second.body.prompt).toContain("second question");
    expect(second.body.prompt).not.toContain("first question of b");
    // system prompt is restated so the model keeps its instructions
    expect(second.body.prompt).toContain("thread=b");
  });

  it("gives a different conversation its own session", async () => {
    const exec = makeExecutor();
    const creds = { apiKey: "user-token-distinct", authType: "cookie" };
    const log = { info() {}, warn() {}, error() {}, debug() {} };

    await exec.execute({
      model: "deepseek-v4.1-flash",
      body: { model: "deepseek-v4.1-flash", messages: history("c"), stream: false },
      stream: false,
      credentials: creds,
      log,
    });
    await exec.execute({
      model: "deepseek-v4.1-flash",
      body: { model: "deepseek-v4.1-flash", messages: history("d"), stream: false },
      stream: false,
      credentials: creds,
      log,
    });

    expect(sessionsCreated).toBe(2);
    const [first, second] = completionCalls();
    expect(first.body.chat_session_id).not.toBe(second.body.chat_session_id);
    expect(second.body.parent_message_id).toBeNull();
  });

  it("persistSession:false keeps the old create+delete per turn", async () => {
    const exec = makeExecutor();
    const creds = { apiKey: "user-token-ephemeral", authType: "cookie", providerSpecificData: { persistSession: false } };
    const log = { info() {}, warn() {}, error() {}, debug() {} };

    await exec.execute({
      model: "deepseek-v4.1-flash",
      body: { model: "deepseek-v4.1-flash", messages: history("e"), stream: false },
      stream: false,
      credentials: creds,
      log,
    });
    await exec.execute({
      model: "deepseek-v4.1-flash",
      body: {
        model: "deepseek-v4.1-flash",
        messages: [...history("e"), { role: "assistant", content: "echo-2" }, { role: "user", content: "next" }],
        stream: false,
      },
      stream: false,
      credentials: creds,
      log,
    });

    expect(sessionsCreated).toBe(2);
    expect(deleteCalls()).toHaveLength(2);
  });

  it("records the assistant message id from a streamed tool-call turn", async () => {
    const exec = makeExecutor();
    const creds = { apiKey: "user-token-tool", authType: "cookie" };
    const log = { info() {}, warn() {}, error() {}, debug() {} };

    // Turn 1: tool call, streamed
    stubUpstream({ messageId: 7 });
    const r1 = await exec.execute({
      model: "deepseek-v4.1-flash",
      body: {
        model: "deepseek-v4.1-flash",
        messages: [{ role: "user", content: "run echo" }],
        tools: TOOLS,
        stream: true,
      },
      stream: true,
      credentials: creds,
      log,
    });
    await r1.response.text();

    // Turn 2: tool result comes back — must continue from message 7
    stubUpstream({ messageId: 9 });
    await exec.execute({
      model: "deepseek-v4.1-flash",
      body: {
        model: "deepseek-v4.1-flash",
        messages: [
          { role: "user", content: "run echo" },
          { role: "assistant", content: null, tool_calls: [{ id: "call_0", type: "function", function: { name: "bash", arguments: '{"command":"echo hi"}' } }] },
          { role: "tool", tool_call_id: "call_0", name: "bash", content: "hi" },
        ],
        tools: TOOLS,
        stream: false,
      },
      stream: false,
      credentials: creds,
      log,
    });

    const second = completionCalls()[0];
    expect(second.body.parent_message_id).toBe(7);
    expect(second.body.prompt).toContain("Tool Result (bash)");
  });

  it("deriveConversationKey prefers an explicit session hint", () => {
    const body = { messages: [{ role: "user", content: "hello" }] };
    expect(deriveConversationKey({ ...body, session_id: "s-1" })).toBe("sid:s-1");
    expect(deriveConversationKey({ ...body, conversation_id: "c-1" })).toBe("sid:c-1");
    const hashed = deriveConversationKey(body);
    expect(hashed).toMatch(/^h:[0-9a-f]{24}$/);
    expect(deriveConversationKey(body)).toBe(hashed);
    expect(deriveConversationKey({ messages: [{ role: "user", content: "other" }] })).not.toBe(hashed);
  });

  it("still resumes when the system prompt changes between turns", async () => {
    const exec = makeExecutor();
    const creds = { apiKey: "user-token-sysdrift", authType: "cookie" };
    const log = { info() {}, warn() {}, error() {}, debug() {} };

    await exec.execute({
      model: "deepseek-v4.1-flash",
      body: { model: "deepseek-v4.1-flash", messages: history("drift"), stream: false },
      stream: false,
      credentials: creds,
      log,
    });
    // Hermes rewrites its system prompt as the session grows (clock, tool list).
    await exec.execute({
      model: "deepseek-v4.1-flash",
      body: {
        model: "deepseek-v4.1-flash",
        messages: [
          { role: "system", content: "You are Hermes. thread=drift. Current time 13:10." },
          { role: "user", content: "first question of drift" },
          { role: "assistant", content: "echo-2" },
          { role: "user", content: "second question" },
        ],
        stream: false,
      },
      stream: false,
      credentials: creds,
      log,
    });

    const second = completionCalls()[1];
    expect(second.body.parent_message_id).toBe(2);
    expect(second.body.prompt).not.toContain("first question of drift");
    expect(second.body.prompt).toContain("second question");
    expect(second.body.prompt).toContain("Current time 13:10");
  });

  it("deriveConversationKey ignores the injected tool reminder on the last user turn", () => {
    const plain = { messages: [{ role: "user", content: "run echo" }] };
    const withReminder = {
      messages: [
        {
          role: "user",
          content: "run echo\n\n[Client protocol reminder: the client-tool contract in the system instructions is active.]",
        },
      ],
    };
    expect(deriveConversationKey(withReminder)).toBe(deriveConversationKey(plain));
  });
});
