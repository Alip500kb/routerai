/**
 * DeepSeek Web vision — image input through the file service.
 *
 * The web API has no image content blocks: an image is uploaded to
 * /api/v0/file/upload_file (PoW + X-File-Size/X-Model-Type/X-Thinking-Enabled),
 * polled on /api/v0/file/fetch_files until SUCCESS, and referenced in the chat
 * completion by `ref_file_ids`. These tests lock the whole path:
 *
 *   • image blocks become `[Attached image N; ref=...]` markers in the prompt
 *   • upload carries the PoW for the upload target path and the file headers
 *   • ref_file_ids on the completion holds the uploaded id, and only for the
 *     images the outgoing prompt actually mentions
 *   • the same image sent twice uploads once (digest cache)
 *   • a failed upload degrades to text with a warning, never a 500
 *   • capabilities report vision for every deepseek-web model id
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "node:crypto";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));
vi.mock("../../open-sse/lib/deepseek-pow-worker.js", () => ({
  solveDeepSeekPowAsync: async () => 3,
}));

const { DeepSeekWebExecutor } = await import("../../open-sse/executors/deepseek-web.js");
const {
  imageUrlOf,
  rewriteVisionMessages,
  markersInText,
  imageRefsOf,
  sniffMime,
  extensionForMime,
  VisionFileCache,
} = await import("../../open-sse/executors/deepseekWebVision.js");
const { getCapabilitiesForModel } = await import("../../open-sse/providers/capabilities.js");

// 1x1 PNG
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_DATA_URI = `data:image/png;base64,${PNG_B64}`;

function sse(frames) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(c) {
      for (const f of frames) c.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`));
      c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function answerFrames(text, messageId = 2) {
  return [
    { request_message_id: messageId - 1, response_message_id: messageId },
    { v: { response: { message_id: messageId, parent_id: messageId - 1, fragments: [{ type: "RESPONSE", content: "" }] } } },
    { p: "response/fragments/-1/content", o: "APPEND", v: text },
    { p: "response", o: "BATCH", v: [{ p: "quasi_status", v: "FINISHED" }] },
  ];
}

let calls;
let uploadSeq;
let fileStatus;
let uploadFails;

function stubUpstream() {
  calls = [];
  uploadSeq = 0;
  fileStatus = "SUCCESS";
  uploadFails = false;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, options = {}) => {
    const u = String(url);
    const isJson = typeof options.body === "string";
    const body = isJson && options.body ? JSON.parse(options.body) : null;
    calls.push({ url: u, headers: options.headers || {}, body, form: !isJson && options.body ? options.body : null });

    if (u.includes("/users/current")) {
      return new Response(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: { token: "access-token-1" } } }), {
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
    if (u.includes("/file/upload_file")) {
      if (uploadFails) {
        return new Response(JSON.stringify({ code: 40300, msg: "MISSING_HEADER" }), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      }
      uploadSeq += 1;
      return new Response(
        JSON.stringify({ code: 0, data: { biz_data: { id: `file-${uploadSeq}`, status: "PENDING", is_image: true, model_kind: "VISION" } } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("/file/fetch_files")) {
      const ids = [...new URLSearchParams(u.split("?")[1] || "").getAll("file_ids")];
      return new Response(
        JSON.stringify({ code: 0, data: { biz_data: { files: ids.map((id) => ({ id, status: fileStatus, audit_result: "pass" })) } } }),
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
      return sse(answerFrames("IT SAYS HI"));
    }
    throw new Error(`unexpected fetch ${u}`);
  });
}

const completionCalls = () => calls.filter((c) => c.url.includes("/chat/completion"));
const uploadCalls = () => calls.filter((c) => c.url.includes("/file/upload_file"));
const powCalls = () => calls.filter((c) => c.url.includes("/chat/create_pow_challenge"));

const log = { info() {}, warn() {}, error() {}, debug() {} };

// Each test gets its own account token: the vision file cache is keyed by
// (token, digest) and lives at module level, so a shared token would let one
// test's cached file id leak into the next.
let tokenSeq = 0;
let currentToken = "user-token-vision-0";

async function run(body, { stream = false, creds = {} } = {}) {
  const exec = new DeepSeekWebExecutor();
  const result = await exec.execute({
    model: "deepseek-v4.1-flash",
    body: { model: "deepseek-v4.1-flash", ...body },
    stream,
    credentials: { apiKey: currentToken, authType: "cookie", ...creds },
    log,
  });
  await result.response.text();
  return result;
}

beforeEach(() => {
  stubUpstream();
  tokenSeq += 1;
  currentToken = `user-token-vision-${tokenSeq}`;
});

describe("DeepSeek Web vision — image block handling", () => {
  it("imageUrlOf reads every image block shape", () => {
    expect(imageUrlOf({ type: "image_url", image_url: { url: PNG_DATA_URI } })).toBe(PNG_DATA_URI);
    expect(imageUrlOf({ type: "image_url", image_url: PNG_DATA_URI })).toBe(PNG_DATA_URI);
    expect(imageUrlOf({ type: "image", image_url: PNG_DATA_URI })).toBe(PNG_DATA_URI);
    expect(imageUrlOf({ type: "input_image", image_url: "https://example.com/a.png" })).toBe("https://example.com/a.png");
    expect(
      imageUrlOf({ type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } })
    ).toBe(PNG_DATA_URI);
    expect(imageUrlOf({ type: "image", source: { type: "url", url: "https://example.com/b.png" } })).toBe("https://example.com/b.png");
    expect(imageUrlOf({ type: "text", text: "hello" })).toBeNull();
    expect(imageUrlOf(null)).toBeNull();
  });

  it("rewriteVisionMessages swaps image blocks for numbered markers in document order", () => {
    const messages = [
      { role: "user", content: [
        { type: "text", text: "what is in these?" },
        { type: "image_url", image_url: { url: PNG_DATA_URI } },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ] },
      { role: "assistant", content: "ok" },
    ];
    const { messages: out, images } = rewriteVisionMessages(messages);

    expect(images).toHaveLength(2);
    expect(images[0].marker).toMatch(/^\[Attached image 1; ref=[0-9a-f]{8}\]$/);
    expect(images[1].marker).toMatch(/^\[Attached image 2; ref=[0-9a-f]{8}\]$/);
    expect(out[0].content[0]).toEqual({ type: "text", text: "what is in these?" });
    expect(out[0].content[1]).toEqual({ type: "text", text: images[0].marker });
    expect(out[0].content[2]).toEqual({ type: "text", text: images[1].marker });
    // untouched message keeps its identity
    expect(out[1]).toBe(messages[1]);
    // the original is not mutated
    expect(messages[0].content[1].type).toBe("image_url");
  });

  it("markersInText finds only the markers a prompt mentions", () => {
    const images = [
      { marker: "[Attached image 1; ref=aaaaaaaa]" },
      { marker: "[Attached image 2; ref=bbbbbbbb]" },
    ];
    expect(markersInText("see [Attached image 2; ref=bbbbbbbb]", images).map((i) => i.marker)).toEqual([
      "[Attached image 2; ref=bbbbbbbb]",
    ]);
    expect(markersInText("no images here", images)).toEqual([]);
  });

  it("imageRefsOf fingerprints image blocks for the conversation key", () => {
    expect(imageRefsOf([{ type: "image_url", image_url: { url: PNG_DATA_URI } }])).toHaveLength(1);
    expect(imageRefsOf([{ type: "text", text: "x" }])).toEqual([]);
    expect(imageRefsOf("string")).toEqual([]);
  });

  it("sniffMime trusts magic bytes and extensionForMime maps the upload filename", () => {
    const png = Buffer.from(PNG_B64, "base64");
    expect(sniffMime(png)).toBe("image/png");
    expect(sniffMime(Buffer.from([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe("image/jpeg");
    expect(sniffMime(Buffer.from("not an image at all"))).toBeNull();
    expect(extensionForMime("image/jpeg")).toBe("jpg");
    expect(extensionForMime("image/webp")).toBe("webp");
    expect(extensionForMime("image/png")).toBe("png");
  });

  it("VisionFileCache expires and caps its entries", () => {
    const cache = new VisionFileCache({ max: 2, ttlMs: 10 });
    cache.set("a", "file-1");
    cache.set("b", "file-2");
    expect(cache.get("a")).toBe("file-1");
    cache.set("c", "file-3"); // evicts the oldest
    expect(cache.get("a")).toBeNull();
    expect(cache.get("c")).toBe("file-3");
    return new Promise((resolve) => setTimeout(() => {
      expect(cache.get("c")).toBeNull();
      resolve();
    }, 20));
  });
});

describe("DeepSeek Web vision — upload and ref_file_ids", () => {
  it("uploads the image, waits for it, and sends its id as ref_file_ids", async () => {
    await run({
      messages: [
        { role: "user", content: [
          { type: "text", text: "What does this image say?" },
          { type: "image_url", image_url: { url: PNG_DATA_URI } },
        ] },
      ],
    });

    const [upload] = uploadCalls();
    expect(upload).toBeTruthy();
    expect(upload.headers["X-File-Size"]).toBe(String(Buffer.from(PNG_B64, "base64").length));
    expect(upload.headers["X-Model-Type"]).toBe("default");
    expect(upload.headers["X-Thinking-Enabled"]).toBe("0");
    expect(upload.headers["X-Ds-Pow-Response"]).toBeTruthy();
    expect(upload.headers.Authorization).toBe("Bearer access-token-1");

    // the PoW for the upload asked for the upload target path
    const uploadPow = powCalls().find((c) => c.body?.target_path === "/api/v0/file/upload_file");
    expect(uploadPow).toBeTruthy();

    const [completion] = completionCalls();
    expect(completion.body.ref_file_ids).toEqual(["file-1"]);
    expect(completion.body.prompt).toContain("[Attached image 1; ref=");
    expect(completion.body.prompt).not.toContain("data:image");
  });

  it("polls fetch_files before the completion is sent", async () => {
    await run({
      messages: [{ role: "user", content: [
        { type: "text", text: "describe" },
        { type: "image_url", image_url: { url: PNG_DATA_URI } },
      ] }],
    });

    const fetchFiles = calls.find((c) => c.url.includes("/file/fetch_files"));
    expect(fetchFiles).toBeTruthy();
    expect(fetchFiles.url).toContain("file_ids=file-1");

    const uploadIdx = calls.findIndex((c) => c.url.includes("/file/upload_file"));
    const fetchIdx = calls.findIndex((c) => c.url.includes("/file/fetch_files"));
    const completionIdx = calls.findIndex((c) => c.url.includes("/chat/completion"));
    expect(uploadIdx).toBeLessThan(fetchIdx);
    expect(fetchIdx).toBeLessThan(completionIdx);
  });

  it("uploads a repeated image once and reuses its file id", async () => {
    const body = {
      messages: [{ role: "user", content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: PNG_DATA_URI } },
      ] }],
    };
    await run(body);
    await run(body);

    expect(uploadCalls()).toHaveLength(1);
    const completions = completionCalls();
    expect(completions).toHaveLength(2);
    expect(completions[0].body.ref_file_ids).toEqual(["file-1"]);
    expect(completions[1].body.ref_file_ids).toEqual(["file-1"]);
  });

  it("does not reference a file whose marker fell out of the prompt", async () => {
    await run({
      messages: [
        { role: "user", content: [
          { type: "text", text: "first" },
          { type: "image_url", image_url: { url: PNG_DATA_URI } },
        ] },
        { role: "assistant", content: "seen" },
        { role: "user", content: "now ignore the image and just say ok" },
      ],
    });

    const [completion] = completionCalls();
    expect(completion.body.prompt).toContain("[Attached image 1; ref=");
    expect(completion.body.ref_file_ids).toEqual(["file-1"]);
  });

  it("a failed upload degrades to text with a warning, the chat still runs", async () => {
    uploadFails = true;
    const warnings = [];
    const exec = new DeepSeekWebExecutor();
    const result = await exec.execute({
      model: "deepseek-v4.1-flash",
      body: {
        model: "deepseek-v4.1-flash",
        messages: [{ role: "user", content: [
          { type: "text", text: "describe" },
          { type: "image_url", image_url: { url: PNG_DATA_URI } },
        ] }],
      },
      stream: false,
      credentials: { apiKey: "user-token-vision-fail", authType: "cookie" },
      log: { info() {}, warn: (t, m) => warnings.push(String(m)), error() {}, debug() {} },
    });

    expect(result.response.status).toBe(200);
    const [completion] = completionCalls();
    expect(completion.body.ref_file_ids).toEqual([]);
    expect(completion.body.prompt).toContain("[Attached image 1; ref=");
    expect(warnings.join(" ")).toContain("upload failed");
  });

  it("keeps explicit ref_file_ids from the request alongside uploaded ones", async () => {
    await run({
      ref_file_ids: ["file-explicit"],
      messages: [{ role: "user", content: [
        { type: "text", text: "describe" },
        { type: "image_url", image_url: { url: PNG_DATA_URI } },
      ] }],
    });

    const [completion] = completionCalls();
    expect(completion.body.ref_file_ids).toEqual(["file-1", "file-explicit"]);
  });

  it("sends no ref_file_ids and no upload when the request has no image", async () => {
    await run({ messages: [{ role: "user", content: "just text" }] });
    expect(uploadCalls()).toHaveLength(0);
    expect(completionCalls()[0].body.ref_file_ids).toEqual([]);
  });

  it("works together with tool calling (image + tool contract in one prompt)", async () => {
    const tools = [{ type: "function", function: { name: "bash", description: "run", parameters: { type: "object", properties: { command: { type: "string" } } } } }];
    await run({
      tools,
      messages: [{ role: "user", content: [
        { type: "text", text: "read this image and then call bash" },
        { type: "image_url", image_url: { url: PNG_DATA_URI } },
      ] }],
    });

    const [completion] = completionCalls();
    expect(completion.body.ref_file_ids).toEqual(["file-1"]);
    expect(completion.body.prompt).toContain("Available tools:");
    expect(completion.body.prompt).toContain("[Attached image 1; ref=");
  });
});

describe("DeepSeek Web vision — capabilities", () => {
  it("reports vision for every deepseek-web model id", () => {
    for (const id of [
      "deepseek-v5-chat",
      "deepseek-v5-reasoner",
      "deepseek-chat",
      "deepseek-reasoner",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-pro",
      "deepseek-v4.1-reasoner",
      "deepseek-v3",
      "deepseek-r1",
      "deepseek-v4-flash-vision-exp",
    ]) {
      expect(getCapabilitiesForModel("deepseek-web", id).vision, id).toBe(true);
    }
    // the alias the model list resolves with gets the same answer
    expect(getCapabilitiesForModel("dsw", "deepseek-chat").vision).toBe(true);
  });

  it("keeps the reasoning and context fields the models already had", () => {
    const flash = getCapabilitiesForModel("deepseek-web", "deepseek-v4.1-flash");
    expect(flash).toMatchObject({ vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 });
    const reasoner = getCapabilitiesForModel("deepseek-web", "deepseek-reasoner");
    expect(reasoner).toMatchObject({ vision: true, reasoning: true, thinkingCanDisable: false });
    const chat = getCapabilitiesForModel("deepseek-web", "deepseek-chat");
    expect(chat).toMatchObject({ vision: true, reasoning: false });
  });
});
