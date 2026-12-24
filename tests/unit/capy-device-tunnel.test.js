import { describe, it, expect, vi, afterEach } from "vitest";
import {
  MAX_FRAME_BYTES,
  MAX_STREAM_WINDOW,
  MAX_CONNECTION_WINDOW,
  FRAME_TYPES,
  encodeControl,
  decodeControl,
  encodeDataFrame,
  decodeDataFrame,
} from "../../open-sse/services/capyDevice/protocol.js";
import { CapyDeviceTunnel } from "../../open-sse/services/capyDevice/tunnel.js";

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url, options = {}) {
    this.url = url;
    this.options = options;
    this.headers = options?.headers || {};
    this.readyState = MockWebSocket.CONNECTING;
    this.binaryType = "blob";
    this.sent = [];
    this.listeners = new Map();
    this.closed = false;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type, event = {}) {
    for (const listener of [...(this.listeners.get(type) || [])]) {
      listener({ type, ...event });
    }
  }

  send(data) {
    if (this.readyState !== MockWebSocket.OPEN) {
      throw new Error("MockWebSocket is not open");
    }
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = MockWebSocket.CLOSED;
    this.dispatch("close", { code: 1000, reason: "" });
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.dispatch("open", {});
  }

  receive(data) {
    this.dispatch("message", { data });
  }

  receiveControl(frame) {
    this.receive(JSON.stringify(frame));
  }

  receiveData(streamId, bytes) {
    const frame = encodeDataFrame(streamId, bytes);
    const buffer = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
    this.receive(buffer);
  }

  controlFrames() {
    return this.sent.filter((item) => typeof item === "string").map((item) => JSON.parse(item));
  }

  binaryFrames() {
    return this.sent
      .filter((item) => typeof item !== "string")
      .map((item) => decodeDataFrame(item))
      .filter(Boolean);
  }
}

const BASE_HELLO = {
  deviceId: "device-1",
  hostname: "fedora",
  os: "linux",
  workspaces: ["/home/alip/work"],
  worktreeBase: "/home/alip/.capy/worktrees",
  clientVersion: "0.13.2",
  drive: false,
  desktop: false,
};

function makeTunnel(overrides = {}) {
  MockWebSocket.instances = [];
  return new CapyDeviceTunnel({
    token: "device-token",
    hello: { ...BASE_HELLO },
    WebSocketImpl: MockWebSocket,
    pingIntervalMs: 0,
    ...overrides,
  });
}

function openTunnel(overrides = {}) {
  const tunnel = makeTunnel(overrides);
  tunnel.connect();
  const ws = MockWebSocket.instances[0];
  ws.open();
  return { tunnel, ws };
}

afterEach(() => {
  vi.useRealTimers();
  MockWebSocket.instances = [];
});

describe("capy device protocol", () => {
  it("exposes the measured constants and frame types", () => {
    expect(MAX_FRAME_BYTES).toBe(65536);
    expect(MAX_STREAM_WINDOW).toBe(262144);
    expect(MAX_CONNECTION_WINDOW).toBe(2097152);
    expect(FRAME_TYPES).toEqual([
      "hello",
      "session-config",
      "ready",
      "workspaces-changed",
      "ping",
      "pong",
      "open",
      "response",
      "close",
      "reset",
      "credit",
    ]);
  });

  it("encodes and decodes control frames", () => {
    const frame = { type: "hello", contractVersion: 2, deviceId: "device-1" };
    const text = encodeControl(frame);
    expect(typeof text).toBe("string");
    expect(decodeControl(text)).toEqual(frame);
  });

  it("rejects oversized and malformed control frames", () => {
    expect(() => encodeControl({ type: "hello", pad: "x".repeat(MAX_FRAME_BYTES) })).toThrow();
    expect(() => encodeControl(null)).toThrow();
    expect(() => decodeControl("{")).toThrow();
    expect(() => decodeControl(JSON.stringify({ contractVersion: 2 }))).toThrow();
    expect(() => decodeControl(JSON.stringify({ type: 7 }))).toThrow();
    expect(() => decodeControl(JSON.stringify({ type: "" }))).toThrow();
    expect(() => decodeControl(123)).toThrow();
  });

  it("encodes and decodes binary data frames", () => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    const frame = encodeDataFrame(0x01020304, payload);
    expect(Array.from(frame.subarray(0, 4))).toEqual([1, 2, 3, 4]);

    const decoded = decodeDataFrame(frame);
    expect(decoded.streamId).toBe(0x01020304);
    expect(Array.from(decoded.bytes)).toEqual([1, 2, 3, 4]);

    const arrayBuffer = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
    expect(decodeDataFrame(arrayBuffer).streamId).toBe(0x01020304);

    const padded = new Uint8Array(frame.byteLength + 3);
    padded.set(frame, 2);
    const view = padded.subarray(2, 2 + frame.byteLength);
    expect(decodeDataFrame(view).streamId).toBe(0x01020304);
  });

  it("validates data frame inputs and rejects malformed frames", () => {
    const payload = new Uint8Array([1]);
    expect(() => encodeDataFrame(0, payload)).toThrow();
    expect(() => encodeDataFrame(-1, payload)).toThrow();
    expect(() => encodeDataFrame(1.5, payload)).toThrow();
    expect(() => encodeDataFrame(0x100000000, payload)).toThrow();
    expect(() => encodeDataFrame(2, new Uint8Array(0))).toThrow();
    expect(() => encodeDataFrame(2, new Uint8Array(MAX_FRAME_BYTES + 1))).toThrow();
    expect(() => encodeDataFrame(2, "not bytes")).toThrow();

    expect(decodeDataFrame(null)).toBeNull();
    expect(decodeDataFrame("nope")).toBeNull();
    expect(decodeDataFrame(new ArrayBuffer(0))).toBeNull();
    expect(decodeDataFrame(new ArrayBuffer(4))).toBeNull();
    expect(decodeDataFrame(new Uint8Array([0, 0, 0, 0, 1]).buffer)).toBeNull();
    expect(decodeDataFrame(new Uint8Array(4 + MAX_FRAME_BYTES + 1).buffer)).toBeNull();
  });
});

describe("CapyDeviceTunnel connection lifecycle", () => {
  it("connect sends hello with contractVersion 2 and auth headers", () => {
    const tunnel = makeTunnel({ hello: { ...BASE_HELLO, contractVersion: 99, type: "bogus" } });
    const states = [];
    tunnel.on("state", (state) => states.push(state));

    tunnel.connect();
    expect(tunnel.state).toBe("connecting");
    expect(states).toEqual(["connecting"]);
    expect(MockWebSocket.instances).toHaveLength(1);

    const ws = MockWebSocket.instances[0];
    expect(ws.url).toBe("wss://device-tunnel-production.cloud.capy.ai/tunnel");
    expect(ws.headers).toEqual({
      Authorization: "Bearer device-token",
      "x-capy-device-sso-refusal": "1",
    });
    expect(ws.binaryType).toBe("arraybuffer");

    ws.open();
    expect(tunnel.state).toBe("connected");
    expect(states).toEqual(["connecting", "connected"]);

    const hello = ws.controlFrames()[0];
    expect(hello).toMatchObject({
      type: "hello",
      contractVersion: 2,
      deviceId: "device-1",
      hostname: "fedora",
      os: "linux",
      workspaces: ["/home/alip/work"],
      worktreeBase: "/home/alip/.capy/worktrees",
      clientVersion: "0.13.2",
      drive: false,
      desktop: false,
    });
    tunnel.close();
  });

  it("answers ping with pong", () => {
    const { tunnel, ws } = openTunnel();
    ws.receiveControl({ type: "ping" });
    expect(ws.controlFrames().at(-1)).toEqual({ type: "pong" });
    tunnel.close();
  });

  it("handles session-config by announcing workspaces and ready", () => {
    const tunnel = makeTunnel();
    const configs = [];
    const states = [];
    tunnel.on("session-config", (frame) => configs.push(frame));
    tunnel.on("state", (state) => states.push(state));
    tunnel.connect();
    const ws = MockWebSocket.instances[0];
    ws.open();

    const config = {
      type: "session-config",
      backingId: "backing-1",
      bearer: "session-bearer",
      transferSecret: "transfer-secret",
    };
    ws.receiveControl(config);

    expect(configs).toEqual([config]);
    expect(tunnel.state).toBe("ready");
    expect(states).toEqual(["connecting", "connected", "ready"]);
    const frames = ws.controlFrames();
    expect(frames).toContainEqual({
      type: "workspaces-changed",
      workspaces: ["/home/alip/work"],
    });
    expect(frames.at(-1)).toEqual({ type: "ready" });
    tunnel.close();
  });

  it("uses updated workspaces when announcing workspaces-changed", () => {
    const { tunnel, ws } = openTunnel();
    tunnel.workspaces = ["/custom/workspace"];
    ws.receiveControl({
      type: "session-config",
      backingId: "backing-1",
      bearer: "session-bearer",
      transferSecret: "transfer-secret",
    });
    expect(ws.controlFrames()).toContainEqual({
      type: "workspaces-changed",
      workspaces: ["/custom/workspace"],
    });
    tunnel.close();
  });

  it("emits open, response, close, and reset events", () => {
    const { tunnel, ws } = openTunnel();
    const events = { open: [], response: [], close: [], reset: [] };
    tunnel.on("open", (frame) => events.open.push(frame));
    tunnel.on("response", (frame) => events.response.push(frame));
    tunnel.on("close", (frame) => events.close.push(frame));
    tunnel.on("reset", (frame) => events.reset.push(frame));

    const open = {
      type: "open",
      streamId: 2,
      kind: "invoke",
      method: "GET",
      path: "/v1/models",
      headers: { accept: "application/json" },
    };
    ws.receiveControl(open);
    expect(events.open).toEqual([open]);
    expect(tunnel.streams.get(2)).toMatchObject({ sendWindow: 262144, received: 0 });

    const response = {
      type: "response",
      streamId: 2,
      status: 200,
      headers: { "content-type": "application/json" },
    };
    ws.receiveControl(response);
    expect(events.response).toEqual([response]);

    ws.receiveControl({ type: "close", streamId: 2 });
    expect(events.close).toEqual([{ streamId: 2 }]);
    expect(tunnel.streams.has(2)).toBe(false);

    ws.receiveControl({ type: "reset", streamId: 4, reason: "cancelled" });
    expect(events.reset).toEqual([{ streamId: 4, reason: "cancelled" }]);
    tunnel.close();
  });

  it("sends response, close, and reset control frames", () => {
    const { tunnel, ws } = openTunnel();
    tunnel.respond(2, {
      status: 201,
      headers: { "x-test": "1" },
      setCookie: ["a=b"],
      serviceMs: 12,
    });
    expect(ws.controlFrames().at(-1)).toEqual({
      type: "response",
      streamId: 2,
      status: 201,
      headers: { "x-test": "1" },
      setCookie: ["a=b"],
      serviceMs: 12,
    });

    tunnel.closeStream(2);
    expect(ws.controlFrames().at(-1)).toEqual({ type: "close", streamId: 2 });

    tunnel.resetStream(4, "boom");
    expect(ws.controlFrames().at(-1)).toEqual({ type: "reset", streamId: 4, reason: "boom" });
    tunnel.close();
  });

  it("logs a warning for unknown control frames and malformed JSON", () => {
    const warn = vi.fn();
    const { tunnel, ws } = openTunnel({ log: { warn } });
    ws.receiveControl({ type: "mystery", foo: 1 });
    ws.receive("{not json");
    expect(warn).toHaveBeenCalledTimes(2);
    tunnel.close();
  });
});

describe("CapyDeviceTunnel data frames and flow control", () => {
  it("emits data events for binary frames and tracks received bytes", () => {
    const { tunnel, ws } = openTunnel();
    const received = [];
    tunnel.on("data", (frame) => received.push(frame));

    const payload = new Uint8Array([0, 1, 2, 253, 254, 255]);
    ws.receiveData(2, payload);

    expect(received).toHaveLength(1);
    expect(received[0].streamId).toBe(2);
    expect(Array.from(received[0].bytes)).toEqual(Array.from(payload));
    expect(tunnel.streams.get(2).received).toBe(payload.byteLength);
    tunnel.close();
  });

  it("ignores malformed binary frames and logs a warning", () => {
    const warn = vi.fn();
    const { tunnel, ws } = openTunnel({ log: { warn } });
    const received = [];
    tunnel.on("data", (frame) => received.push(frame));

    ws.receive(new Uint8Array([0, 0, 0]).buffer);
    ws.receive(new Uint8Array([0, 0, 0, 0, 1]).buffer);

    expect(received).toEqual([]);
    expect(warn).toHaveBeenCalled();
    tunnel.close();
  });

  it("chunks sendData at 65536 bytes and queues until credit arrives", () => {
    const { tunnel, ws } = openTunnel();

    const first = new Uint8Array(200000);
    for (let i = 0; i < first.length; i += 1) first[i] = i % 251;
    tunnel.sendData(2, first);

    let frames = ws.binaryFrames();
    expect(frames.map((frame) => frame.bytes.byteLength)).toEqual([65536, 65536, 65536, 3392]);
    expect(frames.every((frame) => frame.streamId === 2)).toBe(true);

    const joined = new Uint8Array(first.byteLength);
    let offset = 0;
    for (const frame of frames) {
      joined.set(frame.bytes, offset);
      offset += frame.bytes.byteLength;
    }
    expect(joined).toEqual(first);
    expect(tunnel.streams.get(2).sendWindow).toBe(MAX_STREAM_WINDOW - 200000);
    expect(tunnel.connectionSendWindow).toBe(MAX_CONNECTION_WINDOW - 200000);

    tunnel.sendData(2, new Uint8Array(100000).fill(9));
    frames = ws.binaryFrames();
    expect(frames).toHaveLength(5);
    expect(frames[4].bytes.byteLength).toBe(62144);
    expect(tunnel.streams.get(2).sendWindow).toBe(0);
    expect(tunnel.streams.get(2).queuedBytes).toBe(37856);

    ws.receiveControl({ type: "credit", streamId: 2, bytes: 262144 });
    frames = ws.binaryFrames();
    expect(frames).toHaveLength(6);
    expect(frames[5].bytes.byteLength).toBe(37856);
    expect(tunnel.streams.get(2).queuedBytes).toBe(0);
    expect(tunnel.streams.get(2).sendWindow).toBe(MAX_STREAM_WINDOW - 37856);
    tunnel.close();
  });

  it("respects the connection send window and flushes on streamId 0 credit", () => {
    const { tunnel, ws } = openTunnel();

    for (let i = 0; i < 32; i += 1) {
      tunnel.sendData(2 + i * 2, new Uint8Array(65536).fill(i));
    }
    expect(tunnel.connectionSendWindow).toBe(0);
    expect(ws.binaryFrames()).toHaveLength(32);

    tunnel.sendData(100, new Uint8Array(1000).fill(7));
    expect(ws.binaryFrames()).toHaveLength(32);
    expect(tunnel.streams.get(100).queuedBytes).toBe(1000);

    ws.receiveControl({ type: "credit", streamId: 0, bytes: 1000 });
    const frames = ws.binaryFrames();
    expect(frames).toHaveLength(33);
    expect(frames[32].streamId).toBe(100);
    expect(frames[32].bytes.byteLength).toBe(1000);
    tunnel.close();
  });

  it("closeStream waits for queued data to flush before sending close", () => {
    const { tunnel, ws } = openTunnel();
    tunnel.sendData(2, new Uint8Array(300000).fill(3));
    expect(ws.binaryFrames()).toHaveLength(4);

    tunnel.closeStream(2);
    expect(ws.controlFrames().some((frame) => frame.type === "close")).toBe(false);

    ws.receiveControl({ type: "credit", streamId: 2, bytes: 262144 });
    expect(ws.binaryFrames()).toHaveLength(5);
    expect(ws.controlFrames().at(-1)).toEqual({ type: "close", streamId: 2 });
    expect(tunnel.streams.has(2)).toBe(false);
    tunnel.close();
  });

  it("acknowledge sends both credit frames and reduces received bytes", () => {
    const { tunnel, ws } = openTunnel();
    ws.receiveData(2, new Uint8Array(1000).fill(1));
    expect(tunnel.streams.get(2).received).toBe(1000);

    tunnel.acknowledge(2, 400);
    expect(ws.controlFrames().slice(-2)).toEqual([
      { type: "credit", streamId: 2, bytes: 400 },
      { type: "credit", streamId: 0, bytes: 400 },
    ]);
    expect(tunnel.streams.get(2).received).toBe(600);

    tunnel.acknowledge(2, 600);
    expect(ws.controlFrames().slice(-2)).toEqual([
      { type: "credit", streamId: 2, bytes: 600 },
      { type: "credit", streamId: 0, bytes: 600 },
    ]);
    expect(tunnel.streams.get(2).received).toBe(0);
    tunnel.close();
  });
});

describe("CapyDeviceTunnel reconnect and close", () => {
  it("reconnects with exponential backoff after an unexpected close", () => {
    vi.useFakeTimers();
    const tunnel = makeTunnel({ reconnectBaseMs: 100, reconnectMaxMs: 250 });
    const states = [];
    tunnel.on("state", (state) => states.push(state));

    tunnel.connect();
    const ws1 = MockWebSocket.instances[0];
    ws1.open();
    expect(tunnel.state).toBe("connected");

    ws1.close();
    expect(tunnel.state).toBe("closed");
    expect(states).toEqual(["connecting", "connected", "closed"]);

    vi.advanceTimersByTime(99);
    expect(MockWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(tunnel.state).toBe("connecting");

    const ws2 = MockWebSocket.instances[1];
    ws2.close();
    vi.advanceTimersByTime(199);
    expect(MockWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(3);

    const ws3 = MockWebSocket.instances[2];
    ws3.close();
    vi.advanceTimersByTime(249);
    expect(MockWebSocket.instances).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(MockWebSocket.instances).toHaveLength(4);

    const ws4 = MockWebSocket.instances[3];
    ws4.open();
    expect(tunnel.state).toBe("connected");
    ws4.close();
    vi.advanceTimersByTime(100);
    expect(MockWebSocket.instances).toHaveLength(5);
    tunnel.close();
  });

  it("does not reconnect when reconnect is false", () => {
    vi.useFakeTimers();
    const tunnel = makeTunnel({ reconnect: false, reconnectBaseMs: 10 });
    tunnel.connect();
    const ws = MockWebSocket.instances[0];
    ws.open();
    ws.close();
    vi.advanceTimersByTime(1000);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(tunnel.state).toBe("closed");
    tunnel.close();
  });

  it("close() stops reconnect and closes the socket", () => {
    vi.useFakeTimers();
    const tunnel = makeTunnel({ reconnectBaseMs: 100 });
    tunnel.connect();
    const ws = MockWebSocket.instances[0];
    ws.open();

    tunnel.close();
    expect(tunnel.state).toBe("closed");
    expect(ws.closed).toBe(true);
    vi.advanceTimersByTime(10000);
    expect(MockWebSocket.instances).toHaveLength(1);

    const tunnel2 = makeTunnel({ reconnectBaseMs: 100 });
    tunnel2.connect();
    const ws2 = MockWebSocket.instances[0];
    ws2.open();
    ws2.close();
    expect(tunnel2.state).toBe("closed");
    tunnel2.close();
    vi.advanceTimersByTime(10000);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("sends periodic ping frames while connected and stops after close", () => {
    vi.useFakeTimers();
    const tunnel = makeTunnel({ pingIntervalMs: 1000 });
    tunnel.connect();
    const ws = MockWebSocket.instances[0];
    ws.open();

    vi.advanceTimersByTime(1000);
    expect(ws.controlFrames().at(-1)).toEqual({ type: "ping" });
    vi.advanceTimersByTime(1000);
    expect(ws.controlFrames().filter((frame) => frame.type === "ping")).toHaveLength(2);

    tunnel.close();
    vi.advanceTimersByTime(5000);
    expect(ws.controlFrames().filter((frame) => frame.type === "ping")).toHaveLength(2);
  });
});
