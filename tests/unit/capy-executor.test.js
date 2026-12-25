/**
 * Capy executor — protocol contract (measured on capy-desktop 0.13.2, linux x86_64).
 *
 * What is locked here:
 *   • safeStorage basic_text decrypt: "v10" + AES-128-CBC, key
 *     PBKDF2-HMAC-SHA1("peanuts","saltysalt",1,16), IV 16 spaces
 *   • Clerk session token mint MUST travel as the __client cookie (azp claim);
 *     an Authorization-minted token is rejected by api.capy.ai with 401
 *   • a jam is created on a DEVICE with a real worktree root; cloud jams need
 *     credits (measured: error event code "insufficient_credits")
 *   • the create body carries model as { modelId, reasoningMode } — a string
 *     answers a bare 400 — and the prompt rides in `message`; no /message call
 *   • the answer is the assistant message_user/final text block
 *   • tools[] is NOT bridged: the jam owns its own agent tools, a tools
 *     contract written into the prompt is read as prompt injection
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

// Keep the executor away from a real ~/.xrouter/capy-device.json: the tests
// pin the device stored on the connection row.
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-capy-exec-"));
process.env.DATA_DIR = tmpDataDir;

const mod = await import("../../open-sse/executors/capy.js");
const {
  CapyExecutor,
  decryptCapyBlob,
  extractCapyAnswer,
  resolveReasoningMode,
  resolveCapyModel,
  newJamId,
  __selftest,
} = mod;

function encryptBlob(plain) {
  const key = crypto.pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  const c = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  const body = Buffer.concat([c.update(Buffer.from(plain, "utf8")), c.final()]);
  return Buffer.concat([Buffer.from("v10", "latin1"), body]).toString("base64");
}

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });

const ndjsonRes = (frames, status = 200) =>
  new Response(frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n", {
    status,
    headers: { "Content-Type": "application/x-ndjson" },
  });

const streamWithEvents = (items) =>
  ndjsonRes([
    { kind: "page", serverNow: new Date().toISOString() },
    ...items.map((item) => ({ kind: "event", item })),
    { kind: "end", cursor: null, avatarUrls: {} },
  ]);

const answerEvent = (text, extraBlocks = [], id = "01MAKTESTEVENT0000000000001") => ({
  id,
  kind: "assistant",
  state: "committed",
  payload: {
    blocks: [
      ...extraBlocks,
      { type: "tool_use", toolName: "message_user", args: { state: "final", text } },
    ],
  },
});

describe("capy executor", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    mod.resetCapyTokenCache();
    mod.resetCapyDiscoveryCache();
    // Cleanup is exercised in its own block below; keep the protocol tests
    // from scheduling a background settle against the mock.
    process.env.CAPY_THREAD_CLEANUP = "off";
  });

  it("decrypts an Electron basic_text safeStorage blob", () => {
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJpZCI6ImNsaWVudF94In0.sig";
    const b64 = encryptBlob(jwt);
    expect(b64.startsWith(Buffer.from("v10").toString("base64"))).toBe(true);
    expect(decryptCapyBlob(b64)).toBe(jwt);
  });

  it("passes a non-v10 blob through untouched", () => {
    expect(decryptCapyBlob(Buffer.from("plain-token").toString("base64"))).toBe("plain-token");
  });

  it("mints the session JWT through the __client cookie, never Authorization", async () => {
    // The session comes from the OAuth connection row (browser login), not
    // from a desktop session file.
    const clientJwt = "eyJhbGciOiJSUzI1NiJ9.eyJpZCI6ImNsaWVudF90ZXN0In0.sig";
    fetchMock.mockResolvedValueOnce(jsonRes({ object: "token", jwt: "minted-session-jwt" }));
    const jwt = await mod.mintCapySessionJwt({
      force: true,
      session: { sessionId: "sess_x", clientJwt, userId: "user_x" },
    });
    expect(jwt).toBe("minted-session-jwt");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://clerk.capy.ai/v1/client/sessions/sess_x/tokens");
    expect(init.headers.Cookie).toBe(`__client=${clientJwt}`);
    expect(init.headers.Origin).toBe("https://capy.ai");
    expect(init.headers.__clerk_api_version).toBe("2026-08-20");
    expect(init.headers._clerk_js_version).toBe("6.43.1");
    expect(init.headers.Authorization).toBeUndefined();
  });

  it("reads the answer from the assistant message_user/final block", () => {
    const items = [
      { id: "e1", kind: "message", state: "answered", payload: { text: "hi" } },
      {
        id: "e2",
        kind: "assistant",
        state: "committed",
        payload: {
          blocks: [
            { type: "thinking", text: "thinking..." },
            { type: "tool_use", toolName: "message_user", args: { state: "final", text: "pong" } },
          ],
        },
      },
    ];
    expect(extractCapyAnswer(items)).toBe("pong");
  });

  it("surfaces an upstream error event with its code", () => {
    const items = [
      {
        id: "e1",
        kind: "error",
        state: "committed",
        payload: { code: "insufficient_credits", message: "Paused: cloud machines need Capy credits or a plan", retryable: true },
      },
    ];
    expect(() => extractCapyAnswer(items)).toThrow(/insufficient_credits/);
  });

  it("falls back to a text block when the final tool_use is absent", () => {
    const items = [
      { id: "e1", kind: "assistant", state: "committed", payload: { blocks: [{ type: "text", text: "hello world" }] } },
    ];
    expect(extractCapyAnswer(items)).toBe("hello world");
  });

  it("normalizes reasoning effort and model ids", () => {
    expect(resolveReasoningMode({ reasoning_effort: "LOW" })).toBe("low");
    expect(resolveReasoningMode({ reasoning: { effort: "xhigh" } })).toBe("xhigh");
    expect(resolveReasoningMode({})).toBe("high");
    expect(resolveCapyModel("particle/particle-1")).toBe("particle/particle-1");
    expect(resolveCapyModel("particle/particle-1(low)")).toBe("particle/particle-1");
    expect(resolveCapyModel("")).toBe("particle/particle-1");
  });

  it("builds a jam id in the measured shape (jam_ + 26 Crockford chars)", () => {
    expect(newJamId()).toMatch(/^jam_[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("create-jam body carries model as an object, a real worktree, and the prompt as message", async () => {
    fetchMock
      // mint
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-1" }))
      // create jam
      .mockResolvedValueOnce(jsonRes({ id: "jam_01TEST", primaryMachine: { kind: "device" } }))
      // events stream: the answer event
      .mockResolvedValueOnce(
        streamWithEvents([
          { id: "e1", kind: "message", state: "answered", payload: { text: "pong please" } },
          answerEvent("pong", [], "e2"),
        ])
      );

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "particle/particle-1",
      body: { messages: [{ role: "user", content: "Reply pong" }] },
      stream: false,
      credentials: {
        accessToken: "client-jwt-create",
        providerSpecificData: {
          sessionId: "sess_create",
          orgId: "org_test",
          deviceId: "device_test",
          worktreeRoot: "/tmp/capy-wt",
        },
      },
      log: { info() {}, warn() {}, debug() {} },
    });

    expect(res.response.status).toBe(200);
    const body = await res.response.json();
    expect(body.choices[0].message.content).toBe("pong");
    expect(body.choices[0].finish_reason).toBe("stop");

    // Find the create-jam call (POST /jams).
    const createCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/app/orgs/org_test/jams"));
    expect(createCall).toBeTruthy();
    const payload = JSON.parse(createCall[1].body);
    expect(payload.model).toEqual({ modelId: "particle/particle-1", reasoningMode: "medium" });
    expect(typeof payload.message).toBe("string");
    expect(payload.message.length).toBeGreaterThan(0);
    expect(payload.device.deviceId).toBe("device_test");
    expect(payload.device.workspace).toMatchObject({ kind: "worktree", root: "/tmp/capy-wt" });
    // No /message call: the prompt rides in create.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/message"))).toBe(false);
  });

  it("uses the OAuth connection session (accessToken + sessionId) instead of the desktop file", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-oauth" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01OAUTH", primaryMachine: { kind: "device" } }))
      .mockResolvedValueOnce(streamWithEvents([answerEvent("oauth pong", [], "e1")]));

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "anthropic/claude-opus-5-6",
      body: { messages: [{ role: "user", content: "Reply pong" }] },
      stream: false,
      credentials: {
        accessToken: "client-jwt-from-connection",
        providerSpecificData: {
          sessionId: "sess_oauth",
          userId: "user_oauth",
          orgId: "org_oauth",
          deviceId: "device_oauth",
          worktreeRoot: "/tmp/capy-wt-oauth",
        },
      },
      log: { info() {}, warn() {}, debug() {} },
    });

    expect(res.response.status).toBe(200);
    const body = await res.response.json();
    expect(body.choices[0].message.content).toBe("oauth pong");

    const [mintUrl, mintInit] = fetchMock.mock.calls[0];
    expect(mintUrl).toBe("https://clerk.capy.ai/v1/client/sessions/sess_oauth/tokens");
    expect(mintInit.headers.Cookie).toBe("__client=client-jwt-from-connection");

    const createCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/app/orgs/org_oauth/jams"));
    expect(createCall).toBeTruthy();
    const payload = JSON.parse(createCall[1].body);
    expect(payload.model).toEqual({ modelId: "anthropic/claude-opus-5-6", reasoningMode: "medium" });
    expect(payload.device.deviceId).toBe("device_oauth");
    expect(payload.device.workspace).toMatchObject({ kind: "worktree", root: "/tmp/capy-wt-oauth" });
  });

  it("resolves reasoning effort against the model's catalogue efforts", () => {
    // explicit effort accepted when the model supports it
    expect(resolveReasoningMode({ reasoning_effort: "xhigh" }, "anthropic/claude-opus-5-6")).toBe("xhigh");
    // qwen3.8-max has no "high" effort -> falls back to its default
    expect(resolveReasoningMode({ reasoning_effort: "high" }, "qwen/qwen3.8-max")).toBe("medium");
    // model without effort control keeps the default
    expect(resolveReasoningMode({}, "anthropic/claude-haiku-4-5")).toBe("high");
    // particle-1 default is medium
    expect(resolveReasoningMode({}, "particle/particle-1")).toBe("medium");
  });

  it("registers capy as an OAuth provider with the full 76-model catalogue (73 + 3 free-with-ads)", async () => {
    const { default: registry } = await import("../../open-sse/providers/registry/index.js");
    const entry = registry.find((r) => r.id === "capy");
    expect(entry).toBeTruthy();
    expect(entry.category).toBe("oauth");
    expect(entry.authType).toBe("oauth");
    expect(entry.hasOAuth).toBe(true);
    expect(entry.authModes).toEqual(["oauth"]);
    expect(entry.noAuth).toBeUndefined();
    expect(entry.models.length).toBe(76);
    expect(entry.models.some((m) => m.id === "particle/particle-1" && m.isFree)).toBe(true);
    expect(entry.models.some((m) => m.id === "anthropic/claude-opus-5-6")).toBe(true);
    const ads = entry.models.filter((m) => m.ads === true);
    expect(ads.map((m) => m.id).sort()).toEqual([
      "deepseek/deepseek-v4.1-flash-1214-ads",
      "deepseek/deepseek-v4.1-flash-ads",
      "zai/glm-5.3-flash-ads",
    ]);
    expect(ads.every((m) => m.isFree === true)).toBe(true);
    expect(entry.modelsFetcher).toEqual({ url: "https://api.capy.ai/app/models", type: "capy-free" });
  });

  it("normalizes the live /app/models payload into registry models", async () => {
    const { normalizeCapyModelList } = await import("../../open-sse/services/capyModels.js");
    const models = normalizeCapyModelList([
      {
        id: "particle/particle-1",
        name: "Particle-1",
        limits: { context: 1048576, output: 131072 },
        pricing: { input: 0, output: 0 },
        efforts: ["low", "medium", "high"],
      },
      {
        id: "anthropic/claude-opus-5-6",
        name: "Claude Opus 5.6",
        limits: { context: 1000000, output: 128000 },
        pricing: { input: 4, output: 20 },
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
    ]);
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      id: "particle/particle-1",
      name: "Particle-1",
      contextLength: 1048576,
      maxOutput: 131072,
      reasoning: true,
      thinkingLevels: ["low", "medium", "high"],
      isFree: true,
    });
    expect(models[1].isFree).toBeUndefined();
    expect(models[1].thinkingLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("marks free-with-ads models free only when the IP/region is eligible", async () => {
    const { normalizeCapyModelList } = await import("../../open-sse/services/capyModels.js");
    const models = normalizeCapyModelList([
      {
        id: "deepseek/deepseek-v4.1-flash-1214-ads",
        name: "DeepSeek V4.1 Flash 1214",
        limits: { context: 1048576, output: 65536 },
        pricing: { input: 0, output: 0 },
        efforts: ["none", "low", "high", "max"],
        defaultEffort: "high",
        ads: true,
        unavailable: null,
      },
      {
        id: "zai/glm-5.3-flash-ads",
        name: "GLM-5.3-Flash",
        limits: { context: 1048576, output: 65536 },
        pricing: { input: 0, output: 0 },
        efforts: ["low", "high", "max"],
        ads: true,
        unavailable: "region",
      },
    ]);
    expect(models[0]).toMatchObject({ id: "deepseek/deepseek-v4.1-flash-1214-ads", isFree: true, ads: true, defaultEffort: "high" });
    expect(models[0].unavailable).toBeUndefined();
    // Region-locked: still an ads model, but not free and flagged unavailable.
    expect(models[1]).toMatchObject({ id: "zai/glm-5.3-flash-ads", ads: true, unavailable: "region" });
    expect(models[1].isFree).toBeUndefined();
  });

  it("sends the desktop client feature header so the ads catalogue is unlocked", async () => {
    const { resolveCapyModels } = await import("../../open-sse/services/capyModels.js");
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-models" }))
      .mockResolvedValueOnce(jsonRes([
        { id: "particle/particle-1", name: "Particle-1", limits: { context: 1048576, output: 131072 }, pricing: { input: 0, output: 0 }, optionalAds: true },
        { id: "zai/glm-5.3-flash-ads", name: "GLM-5.3-Flash", limits: { context: 1048576, output: 65536 }, pricing: { input: 0, output: 0 }, ads: true, unavailable: null },
      ]));
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    let models;
    try {
      models = await resolveCapyModels({
        accessToken: "client-jwt",
        providerSpecificData: { sessionId: "sess_models", orgId: "org_models" },
      });
    } finally {
      globalThis.fetch = origFetch;
    }
    expect(models).toHaveLength(2);
    const modelsCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/app/models?orgId=org_models"));
    expect(modelsCall).toBeTruthy();
    expect(modelsCall[1].headers["x-capy-client-features"]).toContain("ads-models");
    expect(modelsCall[1].headers["x-capy-client-surface"]).toBe("desktop");
    expect(models.find((m) => m.id === "zai/glm-5.3-flash-ads")).toMatchObject({ isFree: true, ads: true });
  });

  it("keeps assistant tool_calls in the flattened prompt for the tool-result turn", () => {
    const prompt = mod.__selftest.messagesToPrompt([
      { role: "user", content: "Weather in Jakarta?" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Jakarta"}' } }] },
      { role: "tool", name: "get_weather", content: '{"temp":30}' },
    ]);
    expect(prompt).toContain('Assistant: [tool_call] get_weather({"city":"Jakarta"})');
    expect(prompt).toContain('Tool result (get_weather): {"temp":30}');
  });

  it("sends a stable desktop client id header", () => {
    const headers = mod.capyClientHeaders();
    expect(headers["x-capy-client-id"]).toMatch(/^[a-f0-9]{32}$/);
    expect(mod.capyClientHeaders()["x-capy-client-id"]).toBe(headers["x-capy-client-id"]);
  });

  it("maps jam events to reasoning, tool activity and content deltas", () => {
    const state = { reasoning: "", content: "", answer: null, finalSeen: false, error: null };
    const deltas = mod.applyCapyEvent(
      {
        id: "e1",
        kind: "assistant",
        state: "committed",
        payload: {
          blocks: [
            { type: "thinking", text: "thinking about weather" },
            { type: "tool_use", toolName: "web_search", args: { query: "Jakarta weather" } },
            { type: "text", text: "Let me check." },
          ],
        },
      },
      state
    );
    expect(deltas).toEqual([
      { reasoning_content: "thinking about weather" },
      { reasoning_content: "\n→ web_search(Jakarta weather)\n" },
      { content: "Let me check." },
    ]);
    // The final message_user repeats the streamed text: no duplicate content.
    const finalDeltas = mod.applyCapyEvent(answerEvent("Let me check.", [], "e2"), state);
    expect(finalDeltas).toEqual([]);
    expect(state.finalSeen).toBe(true);
    expect(state.answer).toBe("Let me check.");
    expect(state.content).toBe("Let me check.");
    expect(state.reasoning).toContain("thinking about weather");
  });

  it("streams reasoning_content, tool activity and content over SSE", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-stream" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01STREAM", primaryMachine: { kind: "device" } }))
      .mockResolvedValueOnce(
        streamWithEvents([
          {
            id: "e1",
            kind: "assistant",
            state: "committed",
            payload: {
              blocks: [
                { type: "thinking", text: "checking the weather" },
                { type: "tool_use", toolName: "web_search", args: { query: "Jakarta weather" } },
              ],
            },
          },
          answerEvent("It is rainy in Jakarta.", [], "e2"),
        ])
      );

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "particle/particle-1",
      body: { messages: [{ role: "user", content: "Weather in Jakarta?" }] },
      stream: true,
      credentials: {
        accessToken: "client-jwt-stream",
        providerSpecificData: { sessionId: "sess_stream", orgId: "org_stream", deviceId: "device_stream", worktreeRoot: "/tmp/capy-wt-stream" },
      },
      log: { info() {}, warn() {}, debug() {} },
    });
    expect(res.response.status).toBe(200);
    expect(res.response.headers.get("Content-Type")).toBe("text/event-stream");
    const sse = await res.response.text();
    const chunks = sse
      .split("\n\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice(6)));
    const reasoning = chunks.map((c) => c.choices[0].delta.reasoning_content || "").join("");
    const content = chunks.map((c) => c.choices[0].delta.content || "").join("");
    expect(reasoning).toContain("checking the weather");
    expect(reasoning).toContain("→ web_search(Jakarta weather)");
    expect(content).toBe("It is rainy in Jakarta.");
    expect(sse).toContain("data: [DONE]");
    // The stream endpoint is the desktop app's own route.
    const streamCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/events/stream"));
    expect(streamCall).toBeTruthy();
    expect(streamCall[1].headers["x-capy-client-features"]).toContain("ads-models");
  });

  it("bridges client tools[] through the prompt and returns tool_calls", async () => {
    const tools = [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Get the current weather for a city",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
      },
    ];
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-tools" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01TOOLS", primaryMachine: { kind: "device" } }))
      .mockResolvedValueOnce(
        streamWithEvents([
          answerEvent('<tool>{"name": "get_weather", "arguments": {"city": "Jakarta"}, "_nonce": "x"}</tool>', [], "e1"),
        ])
      );

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "particle/particle-1",
      body: { messages: [{ role: "user", content: "Weather in Jakarta?" }], tools, tool_choice: "auto" },
      stream: false,
      credentials: {
        accessToken: "client-jwt-tools",
        providerSpecificData: { sessionId: "sess_tools", orgId: "org_tools", deviceId: "device_tools", worktreeRoot: "/tmp/capy-wt-tools" },
      },
      log: { info() {}, warn() {}, debug() {} },
    });
    expect(res.response.status).toBe(200);
    const body = await res.response.json();
    expect(body.choices[0].finish_reason).toBe("tool_calls");
    expect(body.choices[0].message.tool_calls).toHaveLength(1);
    expect(body.choices[0].message.tool_calls[0].function.name).toBe("get_weather");
    expect(JSON.parse(body.choices[0].message.tool_calls[0].function.arguments)).toEqual({ city: "Jakarta" });

    // The prompt carried the plain-text tool contract.
    const createCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/app/orgs/org_tools/jams"));
    const payload = JSON.parse(createCall[1].body);
    expect(payload.message).toContain("get_weather");
    expect(payload.message).toContain("<tool>");
  });

  it("treats a <tool> block in a progress message_user as the tool call", async () => {
    const tools = [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Get the current weather for a city",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
      },
    ];
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-tools-progress" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01TOOLSPROGRESS", primaryMachine: { kind: "device" } }))
      .mockResolvedValueOnce(
        streamWithEvents([
          {
            id: "e1",
            kind: "assistant",
            state: "committed",
            payload: {
              blocks: [
                { type: "thinking", text: "calling get_weather" },
                {
                  type: "tool_use",
                  toolName: "message_user",
                  args: { state: "working", text: '<tool>{"name": "get_weather", "arguments": {"city": "Jakarta"}}</tool>' },
                },
              ],
            },
          },
        ])
      );

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "particle/particle-1",
      body: { messages: [{ role: "user", content: "Weather in Jakarta?" }], tools },
      stream: false,
      credentials: {
        accessToken: "client-jwt-tools-progress",
        providerSpecificData: { sessionId: "sess_tools_progress", orgId: "org_tools_progress", deviceId: "device_tools_progress", worktreeRoot: "/tmp/capy-wt-tools-progress" },
      },
      log: { info() {}, warn() {}, debug() {} },
    });
    const body = await res.response.json();
    expect(body.choices[0].finish_reason).toBe("tool_calls");
    expect(body.choices[0].message.tool_calls[0].function.name).toBe("get_weather");
    expect(JSON.parse(body.choices[0].message.tool_calls[0].function.arguments)).toEqual({ city: "Jakarta" });
    // Stopped following at the tool call: no second stream round.
    const streamCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/events/stream"));
    expect(streamCalls).toHaveLength(1);
  });

  it("streams tool_calls deltas when the model answers with a <tool> block", async () => {
    const tools = [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Get the current weather for a city",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
      },
    ];
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-tools-stream" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01TOOLSSTREAM", primaryMachine: { kind: "device" } }))
      .mockResolvedValueOnce(
        streamWithEvents([
          answerEvent('<tool>{"name": "get_weather", "arguments": {"city": "Jakarta"}}</tool>', [], "e1"),
        ])
      );

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "particle/particle-1",
      body: { messages: [{ role: "user", content: "Weather in Jakarta?" }], tools },
      stream: true,
      credentials: {
        accessToken: "client-jwt-tools-stream",
        providerSpecificData: { sessionId: "sess_tools_stream", orgId: "org_tools_stream", deviceId: "device_tools_stream", worktreeRoot: "/tmp/capy-wt-tools-stream" },
      },
      log: { info() {}, warn() {}, debug() {} },
    });
    const sse = await res.response.text();
    const chunks = sse
      .split("\n\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice(6)));
    const toolDelta = chunks.find((c) => c.choices[0].delta.tool_calls);
    expect(toolDelta).toBeTruthy();
    expect(toolDelta.choices[0].delta.tool_calls[0].function.name).toBe("get_weather");
    expect(JSON.parse(toolDelta.choices[0].delta.tool_calls[0].function.arguments)).toEqual({ city: "Jakarta" });
    expect(chunks.some((c) => c.choices[0].finish_reason === "tool_calls")).toBe(true);
  });
});

describe("capy native-forward tool translation", () => {
  const log = { info() {}, warn() {}, debug() {} };
  const CLAUDE_TOOLS = [
    {
      type: "function",
      function: {
        name: "Bash",
        description: "Run a shell command",
        parameters: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } } },
      },
    },
    {
      type: "function",
      function: {
        name: "Read",
        description: "Read a file",
        parameters: { type: "object", properties: { file_path: { type: "string" } } },
      },
    },
  ];
  const creds = (suffix) => ({
    accessToken: `client-jwt-${suffix}`,
    providerSpecificData: {
      sessionId: `sess_${suffix}`,
      orgId: `org_${suffix}`,
      deviceId: `device_${suffix}`,
      worktreeRoot: "/tmp/capy-wt-native",
    },
  });
  const toolUseEvent = (toolName, args, id = "e1", toolCallId = "call_capy_1") => ({
    id,
    kind: "assistant",
    state: "committed",
    payload: { blocks: [{ type: "tool_use", toolCallId, toolName, args }] },
  });

  beforeEach(() => {
    fetchMock.mockReset();
    mod.resetCapyTokenCache();
    mod.resetCapyDiscoveryCache();
    process.env.CAPY_THREAD_CLEANUP = "off";
    delete process.env.CAPY_TOOL_MODE;
  });

  it("resolves the tool mode from the harness signature and env override", () => {
    const { resolveCapyToolMode } = mod;
    expect(resolveCapyToolMode(CLAUDE_TOOLS)).toBe("native");
    expect(resolveCapyToolMode([{ type: "function", function: { name: "get_weather" } }])).toBe("prompt");
    expect(resolveCapyToolMode([])).toBe("native");
    process.env.CAPY_TOOL_MODE = "prompt";
    expect(resolveCapyToolMode(CLAUDE_TOOLS)).toBe("prompt");
    process.env.CAPY_TOOL_MODE = "native";
    expect(resolveCapyToolMode([{ type: "function", function: { name: "get_weather" } }])).toBe("native");
    delete process.env.CAPY_TOOL_MODE;
  });

  it("translates a jam tool_use into a Claude Code tool_call without injecting the <tool> contract", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-native" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01NATIVE", primaryMachine: { kind: "device" } }))
      .mockResolvedValueOnce(
        streamWithEvents([
          {
            id: "e0",
            kind: "assistant",
            state: "committed",
            payload: { blocks: [{ type: "thinking", text: "I should list the files" }] },
          },
          toolUseEvent("bash", { command: "ls -la", timeoutSeconds: 30 }, "e1", "call_capy_bash"),
        ])
      );

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "particle/particle-1",
      body: { messages: [{ role: "user", content: "List the files" }], tools: CLAUDE_TOOLS, tool_choice: "auto" },
      stream: false,
      credentials: creds("native"),
      log,
    });
    expect(res.response.status).toBe(200);
    const body = await res.response.json();
    expect(body.choices[0].finish_reason).toBe("tool_calls");
    expect(body.choices[0].message.tool_calls).toHaveLength(1);
    const call = body.choices[0].message.tool_calls[0];
    expect(call.id).toBe("call_capy_bash");
    expect(call.type).toBe("function");
    expect(call.function.name).toBe("Bash");
    expect(JSON.parse(call.function.arguments)).toEqual({ command: "ls -la", timeout: 30000 });
    expect(body.choices[0].message.reasoning_content).toContain("I should list the files");

    // No prompt bridge: the prompt is the plain user message.
    const createCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/app/orgs/org_native/jams"));
    const payload = JSON.parse(createCall[1].body);
    expect(payload.message).not.toContain("<tool>");
    expect(payload.message).toContain("List the files");
    // Stopped following at the tool call: one stream round only.
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/events/stream"))).toHaveLength(1);
  });

  it("streams native tool_calls deltas and finish_reason tool_calls", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-native-stream" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01NATIVESTREAM", primaryMachine: { kind: "device" } }))
      .mockResolvedValueOnce(
        streamWithEvents([
          toolUseEvent("read", { path: "/tmp/capy-wt-native/src/app.js", limit: 50 }, "e1", "call_capy_read"),
        ])
      );

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "particle/particle-1",
      body: { messages: [{ role: "user", content: "Read app.js" }], tools: CLAUDE_TOOLS },
      stream: true,
      credentials: creds("native_stream"),
      log,
    });
    const sse = await res.response.text();
    const chunks = sse
      .split("\n\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice(6)));
    const toolDelta = chunks.find((c) => c.choices[0].delta.tool_calls);
    expect(toolDelta).toBeTruthy();
    expect(toolDelta.choices[0].delta.tool_calls[0].index).toBe(0);
    expect(toolDelta.choices[0].delta.tool_calls[0].id).toBe("call_capy_read");
    expect(toolDelta.choices[0].delta.tool_calls[0].function.name).toBe("Read");
    expect(JSON.parse(toolDelta.choices[0].delta.tool_calls[0].function.arguments)).toEqual({
      file_path: "src/app.js",
      limit: 50,
    });
    expect(chunks.some((c) => c.choices[0].finish_reason === "tool_calls")).toBe(true);
  });

  it("ignores an unmapped internal tool and returns the agent's final answer", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-native-unmapped" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01NATIVEUNMAPPED", primaryMachine: { kind: "device" } }))
      .mockResolvedValueOnce(
        streamWithEvents([
          toolUseEvent("memory_save", { key: "x", value: "y" }, "e1", "call_capy_mem"),
          answerEvent("Done, nothing to run.", [], "e2"),
        ])
      );

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "particle/particle-1",
      body: { messages: [{ role: "user", content: "Remember x" }], tools: CLAUDE_TOOLS },
      stream: false,
      credentials: creds("native_unmapped"),
      log,
    });
    const body = await res.response.json();
    expect(body.choices[0].finish_reason).toBe("stop");
    expect(body.choices[0].message.content).toBe("Done, nothing to run.");
    expect(body.choices[0].message.tool_calls).toBeUndefined();
    expect(body.choices[0].message.reasoning_content).toContain("memory_save");
  });

  it("translates an execute tool_use into the harness tool calls it wraps", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-native-execute" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01NATIVEEXECUTE", primaryMachine: { kind: "device" } }))
      .mockResolvedValueOnce(
        streamWithEvents([
          toolUseEvent(
            "execute",
            {
              code: 'const r = await tools.capy.bash({ command: "fastfetch", timeout: 30 });\nreturn { out: (r.output ?? "").slice(0, 6000) };',
            },
            "e1",
            "call_capy_execute"
          ),
        ])
      );

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "particle/particle-1",
      body: { messages: [{ role: "user", content: "Run fastfetch" }], tools: CLAUDE_TOOLS },
      stream: false,
      credentials: creds("native_execute"),
      log,
    });
    expect(res.response.status).toBe(200);
    const body = await res.response.json();
    expect(body.choices[0].finish_reason).toBe("tool_calls");
    expect(body.choices[0].message.tool_calls).toHaveLength(1);
    const call = body.choices[0].message.tool_calls[0];
    expect(call.id).toBe("call_capy_execute");
    expect(call.function.name).toBe("Bash");
    expect(JSON.parse(call.function.arguments)).toEqual({ command: "fastfetch", timeout: 30000 });
  });

  it("prefers xrouter's own headless device over the device stored on the connection", async () => {
    const deviceFile = path.join(tmpDataDir, "capy-device.json");
    fs.writeFileSync(deviceFile, JSON.stringify({ deviceId: "device_own", deviceToken: "tok", orgId: "org_own" }));
    try {
      fetchMock
        .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-own-device" }))
        // discovery: me, orgs, devices, worktrees
        .mockResolvedValueOnce(jsonRes({ preferences: { preferredOrgId: "org_own" } }))
        .mockResolvedValueOnce(jsonRes([{ id: "org_own", name: "Org" }]))
        .mockResolvedValueOnce(
          jsonRes([
            { id: "device_desktop", connected: true },
            { id: "device_own", connected: true },
          ])
        )
        .mockResolvedValueOnce(jsonRes({ entries: [{ root: "/home/alip/.capy/worktrees/jam_own", state: "active" }] }))
        .mockResolvedValueOnce(jsonRes({ id: "jam_01OWNDEVICE", primaryMachine: { kind: "device" } }))
        .mockResolvedValueOnce(streamWithEvents([answerEvent("own device ok", [], "e1")]));

      const ex = new CapyExecutor();
      const res = await ex.execute({
        model: "particle/particle-1",
        body: { messages: [{ role: "user", content: "Hi" }] },
        stream: false,
        credentials: {
          accessToken: "client-jwt-own-device",
          providerSpecificData: {
            sessionId: "sess_own_device",
            orgId: "org_own",
            deviceId: "device_desktop",
            worktreeRoot: "/home/alip/.capy/worktrees/jam_desktop",
          },
        },
        log,
      });
      expect(res.response.status).toBe(200);
      const body = await res.response.json();
      expect(body.choices[0].message.content).toBe("own device ok");
      const createCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/app/orgs/org_own/jams"));
      const payload = JSON.parse(createCall[1].body);
      expect(payload.device.deviceId).toBe("device_own");
      expect(payload.device.workspace.root).toBe("/home/alip/.capy/worktrees/jam_own");
    } finally {
      fs.rmSync(deviceFile, { force: true });
    }
  });

  it("returns the final message_user answer in native mode when the agent does not call a tool", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-native-answer" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01NATIVEANSWER", primaryMachine: { kind: "device" } }))
      .mockResolvedValueOnce(streamWithEvents([answerEvent("All done.", [], "e1")]));

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "particle/particle-1",
      body: { messages: [{ role: "user", content: "Say done" }], tools: CLAUDE_TOOLS },
      stream: false,
      credentials: creds("native_answer"),
      log,
    });
    const body = await res.response.json();
    expect(body.choices[0].finish_reason).toBe("stop");
    expect(body.choices[0].message.content).toBe("All done.");
  });

  it("retries jam creation on a connected device when the stored device is offline", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-offline" }))
      // first createJam: stored desktop device is offline
      .mockResolvedValueOnce(jsonRes({ _tag: "capy/InvalidRequest", message: "This device is offline" }, 400))
      // discovery: me, orgs, devices, worktrees
      .mockResolvedValueOnce(jsonRes({ preferences: { preferredOrgId: "org_offline" } }))
      .mockResolvedValueOnce(jsonRes([{ id: "org_offline", name: "Org" }]))
      .mockResolvedValueOnce(
        jsonRes([
          { id: "device_desktop", connected: false },
          { id: "device_headless", connected: true },
        ])
      )
      .mockResolvedValueOnce(jsonRes({ entries: [{ root: "/home/alip/.capy/worktrees/jam_headless", state: "active" }] }))
      // retry createJam on the headless device
      .mockResolvedValueOnce(jsonRes({ id: "jam_01RETRY", primaryMachine: { kind: "device" } }))
      .mockResolvedValueOnce(streamWithEvents([answerEvent("retried ok", [], "e1")]));

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "particle/particle-1",
      body: { messages: [{ role: "user", content: "Hi" }] },
      stream: false,
      credentials: {
        accessToken: "client-jwt-offline",
        providerSpecificData: {
          sessionId: "sess_offline",
          orgId: "org_offline",
          deviceId: "device_desktop",
          worktreeRoot: "/home/alip/.capy/worktrees/jam_desktop",
        },
      },
      log,
    });
    expect(res.response.status).toBe(200);
    const body = await res.response.json();
    expect(body.choices[0].message.content).toBe("retried ok");
    const createCalls = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/app/orgs/org_offline/jams"));
    expect(createCalls).toHaveLength(2);
    const retryPayload = JSON.parse(createCalls[1][1].body);
    expect(retryPayload.device.deviceId).toBe("device_headless");
    expect(retryPayload.device.workspace.root).toBe("/home/alip/.capy/worktrees/jam_headless");
  });

  it("asks the server to create a new worktree when the device has none", async () => {
    const emptyBase = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-capy-nowt-"));
    const prevBase = process.env.CAPY_WORKTREE_BASE;
    process.env.CAPY_WORKTREE_BASE = emptyBase;
    try {
      fetchMock
        .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-nowt" }))
        // discovery: me, orgs, devices, worktrees (empty)
        .mockResolvedValueOnce(jsonRes({ preferences: { preferredOrgId: "org_nowt" } }))
        .mockResolvedValueOnce(jsonRes([{ id: "org_nowt", name: "Org" }]))
        .mockResolvedValueOnce(jsonRes([{ id: "device_nowt", connected: true }]))
        .mockResolvedValueOnce(jsonRes({ entries: [] }))
        // create jam: the server creates a fresh worktree on the device
        .mockResolvedValueOnce(jsonRes({ id: "jam_01NOWT", primaryMachine: { kind: "device" } }))
        .mockResolvedValueOnce(streamWithEvents([answerEvent("fresh worktree ok", [], "e1")]));

      const ex = new CapyExecutor();
      const res = await ex.execute({
        model: "particle/particle-1",
        body: { messages: [{ role: "user", content: "Hi" }] },
        stream: false,
        credentials: {
          accessToken: "client-jwt-nowt",
          providerSpecificData: {
            sessionId: "sess_nowt",
            orgId: "org_nowt",
            deviceId: "device_nowt",
            worktreeRoot: "",
          },
        },
        log,
      });

      expect(res.response.status).toBe(200);
      const body = await res.response.json();
      expect(body.choices[0].message.content).toBe("fresh worktree ok");
      const createCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/app/orgs/org_nowt/jams"));
      expect(createCall).toBeTruthy();
      const payload = JSON.parse(createCall[1].body);
      expect(payload.device.deviceId).toBe("device_nowt");
      expect(payload.device.workspace).toEqual({ kind: "worktree" });
    } finally {
      if (prevBase === undefined) delete process.env.CAPY_WORKTREE_BASE;
      else process.env.CAPY_WORKTREE_BASE = prevBase;
      fs.rmSync(emptyBase, { recursive: true, force: true });
    }
  });
});

describe("capy thread cleanup", () => {
  const log = { info() {}, warn() {}, debug() {} };
  const session = { sessionId: "sess_cleanup", clientJwt: "client-jwt-cleanup", userId: "user_cleanup" };

  beforeEach(() => {
    fetchMock.mockReset();
    mod.resetCapyTokenCache();
    delete process.env.CAPY_THREAD_CLEANUP_DELAY_MS;
  });

  it("defaults to settle and parses the env override", () => {
    delete process.env.CAPY_THREAD_CLEANUP;
    expect(mod.capyThreadCleanupMode()).toBe("settle");
    process.env.CAPY_THREAD_CLEANUP = "off";
    expect(mod.capyThreadCleanupMode()).toBe("off");
    process.env.CAPY_THREAD_CLEANUP = "delete";
    expect(mod.capyThreadCleanupMode()).toBe("delete");
    process.env.CAPY_THREAD_CLEANUP = "settle";
    expect(mod.capyThreadCleanupMode()).toBe("settle");
  });

  it("settles only the jam it was given, via the app's settle endpoint", async () => {
    process.env.CAPY_THREAD_CLEANUP = "settle";
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-settle" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01CLEANUP", status: "idle" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const timer = mod.scheduleCapyJamCleanup({
      orgId: "org_cleanup",
      jamId: "jam_01CLEANUP",
      session,
      log,
      delayMs: 0,
    });
    expect(timer).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const settleCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/settle"));
    expect(settleCall).toBeTruthy();
    expect(settleCall[0]).toBe("https://api.capy.ai/app/orgs/org_cleanup/jams/jam_01CLEANUP/settle");
    expect(settleCall[1].method).toBe("POST");
    expect(settleCall[1].headers.Authorization).toBe("Bearer jwt-settle");
    expect(settleCall[1].headers["x-capy-client-features"]).toContain("ads-models");
    // Only the jam created by this request is touched.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/jams/delete"))).toBe(false);
  });

  it("deletes the jam through the batch endpoint when opted in", async () => {
    process.env.CAPY_THREAD_CLEANUP = "delete";
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-delete" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01DELETE", status: "idle" }))
      .mockResolvedValueOnce(jsonRes({ outcomes: [{ jamId: "jam_01DELETE", outcome: "ok" }] }));
    await mod.cleanupCapyJam({ orgId: "org_cleanup", jamId: "jam_01DELETE", session, log });
    const deleteCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/jams/delete"));
    expect(deleteCall).toBeTruthy();
    expect(deleteCall[0]).toBe("https://api.capy.ai/app/orgs/org_cleanup/jams/delete");
    expect(JSON.parse(deleteCall[1].body)).toEqual({ jamIds: ["jam_01DELETE"] });
  });

  it("waits for a working jam to go idle before settling", async () => {
    process.env.CAPY_THREAD_CLEANUP = "settle";
    process.env.CAPY_CLEANUP_POLL_MS = "5";
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-idle" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01WORKING", status: "working" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01WORKING", status: "idle" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    try {
      await mod.cleanupCapyJam({ orgId: "org_cleanup", jamId: "jam_01WORKING", session, log });
    } finally {
      delete process.env.CAPY_CLEANUP_POLL_MS;
    }
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    const settleIndex = urls.findIndex((url) => url.endsWith("/settle"));
    expect(settleIndex).toBeGreaterThan(0);
    expect(urls.filter((url) => url.endsWith("/jams/jam_01WORKING")).length).toBe(2);
  });

  it("does nothing when cleanup is off", async () => {
    process.env.CAPY_THREAD_CLEANUP = "off";
    const timer = mod.scheduleCapyJamCleanup({ orgId: "org_cleanup", jamId: "jam_01OFF", session, log, delayMs: 0 });
    expect(timer).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("schedules a settle for the jam a chat request created", async () => {
    process.env.CAPY_THREAD_CLEANUP = "settle";
    process.env.CAPY_THREAD_CLEANUP_DELAY_MS = "0";
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-exec" }))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01EXEC", primaryMachine: { kind: "device" } }))
      .mockResolvedValueOnce(streamWithEvents([answerEvent("pong", [], "e1")]))
      .mockResolvedValueOnce(jsonRes({ id: "jam_01EXEC", status: "idle" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const ex = new CapyExecutor();
    const res = await ex.execute({
      model: "particle/particle-1",
      body: { messages: [{ role: "user", content: "Reply pong" }] },
      stream: false,
      credentials: {
        accessToken: "client-jwt-exec",
        providerSpecificData: {
          sessionId: "sess_exec",
          orgId: "org_exec",
          deviceId: "device_exec",
          worktreeRoot: "/tmp/capy-wt-exec",
        },
      },
      log,
    });
    expect(res.response.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const settleCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/settle"));
    expect(settleCall).toBeTruthy();
    expect(settleCall[0]).toBe("https://api.capy.ai/app/orgs/org_exec/jams/jam_01EXEC/settle");
    delete process.env.CAPY_THREAD_CLEANUP_DELAY_MS;
  });

  it("discovers org, device and worktree root through the Capy API (no desktop files)", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonRes({ object: "token", jwt: "jwt-disc" }))
      .mockResolvedValueOnce(jsonRes({ id: "user_disc", preferences: { preferredOrgId: "org_pref" } }))
      .mockResolvedValueOnce(jsonRes([{ id: "org_other", name: "Other" }, { id: "org_pref", name: "Pref" }]))
      .mockResolvedValueOnce(jsonRes([{ id: "device_off", connected: false }, { id: "device_on", connected: true }]))
      .mockResolvedValueOnce(jsonRes({ entries: [{ root: "/tmp/wt-a", state: "active" }] }));

    const found = await mod.discoverCapyTarget({
      session: { sessionId: "sess_disc", clientJwt: "cj-disc" },
      log: { info() {}, warn() {} },
    });
    expect(found).toMatchObject({
      orgId: "org_pref",
      orgName: "Pref",
      deviceId: "device_on",
      worktreeRoot: "/tmp/wt-a",
    });
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toContain("https://api.capy.ai/app/orgs/org_pref/devices");
    expect(urls).toContain("https://api.capy.ai/app/orgs/org_pref/devices/device_on/worktrees");
  });

  it("returns null from resolveCapySession without an OAuth connection (no desktop fallback)", () => {
    expect(mod.resolveCapySession(null)).toBeNull();
    expect(mod.resolveCapySession({ providerSpecificData: { orgId: "org_x" } })).toBeNull();
    expect(
      mod.resolveCapySession({
        accessToken: "cj",
        providerSpecificData: { sessionId: "sess_x", userId: "user_x" },
      })
    ).toMatchObject({ sessionId: "sess_x", clientJwt: "cj", userId: "user_x" });
  });
});
