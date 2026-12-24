/**
 * Headless Capy device tunnel client (contract version 2).
 *
 * Speaks the measured desktop device protocol: JSON control frames over the
 * WebSocket text channel and 4-byte stream-id-prefixed binary data frames,
 * with per-stream and connection-level credit flow control.
 */
import { EventEmitter } from "node:events";
import {
  MAX_FRAME_BYTES,
  MAX_STREAM_WINDOW,
  MAX_CONNECTION_WINDOW,
  encodeControl,
  decodeControl,
  encodeDataFrame,
  decodeDataFrame,
} from "./protocol.js";

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const DEFAULT_URL = "wss://device-tunnel-production.cloud.capy.ai/tunnel";
const MAX_STREAM_ID = 0xffffffff;

function normalizeBytes(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (typeof SharedArrayBuffer !== "undefined" && bytes instanceof SharedArrayBuffer) {
    return new Uint8Array(bytes);
  }
  throw new Error("Data payload must be binary");
}

function validStreamId(streamId) {
  return Number.isInteger(streamId) && streamId >= 1 && streamId <= MAX_STREAM_ID;
}

export class CapyDeviceTunnel extends EventEmitter {
  constructor({
    url = DEFAULT_URL,
    token,
    hello,
    WebSocketImpl = globalThis.WebSocket,
    log = null,
    reconnect = true,
    pingIntervalMs = 30000,
    reconnectBaseMs = 1000,
    reconnectMaxMs = 30000,
  } = {}) {
    super();
    if (typeof WebSocketImpl !== "function") {
      throw new Error("CapyDeviceTunnel requires a WebSocket implementation");
    }
    this.url = url;
    this.token = token;
    this.hello = hello || {};
    this.WebSocketImpl = WebSocketImpl;
    this.log = log;
    this.reconnect = reconnect;
    this.pingIntervalMs = pingIntervalMs;
    this.reconnectBaseMs = reconnectBaseMs;
    this.reconnectMaxMs = reconnectMaxMs;

    this.workspaces = this.hello.workspaces || [];
    this.sessionConfig = null;
    this.streams = new Map();
    this.connectionSendWindow = MAX_CONNECTION_WINDOW;

    this._state = "closed";
    this._socket = null;
    this._socketListeners = new WeakMap();
    this._manualClose = false;
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
    this._pingTimer = null;
  }

  get state() {
    return this._state;
  }

  connect() {
    this._manualClose = false;
    this._clearReconnectTimer();

    const existing = this._socket;
    if (existing && (existing.readyState === WS_CONNECTING || existing.readyState === WS_OPEN)) {
      return;
    }
    if (existing) {
      this._detachSocket(existing);
      this._socket = null;
    }

    this._setState("connecting");

    const headers = {
      Authorization: `Bearer ${this.token}`,
      "x-capy-device-sso-refusal": "1",
    };

    let ws;
    try {
      ws = new this.WebSocketImpl(this.url, { headers });
    } catch (err) {
      this.log?.warn?.(`[capy-device] failed to open tunnel socket: ${err?.message || err}`);
      this._setState("closed");
      this._scheduleReconnect();
      return;
    }

    this._socket = ws;
    try {
      ws.binaryType = "arraybuffer";
    } catch {
      // Some WebSocket implementations expose binaryType as read-only.
    }

    const listeners = {
      open: () => {
        if (this._socket !== ws) return;
        this._reconnectAttempts = 0;
        try {
          this.announce({ ...this.hello, type: "hello", contractVersion: 2 });
        } catch (err) {
          this.log?.warn?.(`[capy-device] failed to send hello: ${err?.message || err}`);
        }
        this._setState("connected");
        if (this._socket === ws && this._state === "connected") {
          this._startPingTimer();
        }
      },
      message: (event) => {
        if (this._socket !== ws) return;
        this._handleMessage(event?.data);
      },
      close: () => {
        if (this._socket !== ws) return;
        this._detachSocket(ws);
        this._socket = null;
        this._clearPingTimer();
        this._resetStreams();
        this._setState("closed");
        if (!this._manualClose && this.reconnect !== false) {
          this._scheduleReconnect();
        }
      },
      error: (event) => {
        if (this._socket !== ws) return;
        const message = event?.message || event?.error?.message || "socket error";
        this.log?.warn?.(`[capy-device] tunnel socket error: ${message}`);
      },
    };
    this._socketListeners.set(ws, listeners);
    ws.addEventListener("open", listeners.open);
    ws.addEventListener("message", listeners.message);
    ws.addEventListener("close", listeners.close);
    ws.addEventListener("error", listeners.error);
  }

  announce(frame) {
    const text = encodeControl(frame);
    return this._sendText(text);
  }

  respond(streamId, { status, headers = {}, setCookie, serviceMs, sinceOpenMs } = {}) {
    const frame = { type: "response", streamId, status, headers };
    if (setCookie !== undefined) frame.setCookie = setCookie;
    if (serviceMs !== undefined) frame.serviceMs = serviceMs;
    if (sinceOpenMs !== undefined) frame.sinceOpenMs = sinceOpenMs;
    return this.announce(frame);
  }

  sendData(streamId, bytes) {
    if (!validStreamId(streamId)) {
      throw new Error(`Invalid stream id: ${streamId}`);
    }
    const payload = normalizeBytes(bytes);
    if (payload.byteLength === 0) return;

    const stream = this._ensureStream(streamId);
    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);
    stream.queue.push(copy);
    stream.queuedBytes += copy.byteLength;
    this._flushStream(streamId);
  }

  closeStream(streamId) {
    const stream = this.streams.get(streamId);
    if (stream && stream.queue.length > 0) {
      stream.closePending = true;
      return;
    }
    this.announce({ type: "close", streamId });
    this.streams.delete(streamId);
  }

  resetStream(streamId, reason = "") {
    this.announce({ type: "reset", streamId, reason });
    this.streams.delete(streamId);
  }

  acknowledge(streamId, bytes) {
    if (!validStreamId(streamId)) {
      throw new Error(`Invalid stream id: ${streamId}`);
    }
    const amount = Math.floor(Number(bytes));
    if (!Number.isFinite(amount) || amount <= 0) return false;

    const stream = this.streams.get(streamId);
    if (stream) {
      stream.received = Math.max(0, stream.received - amount);
    }
    const streamCredit = this.announce({ type: "credit", streamId, bytes: amount });
    const connectionCredit = this.announce({ type: "credit", streamId: 0, bytes: amount });
    return streamCredit && connectionCredit;
  }

  close() {
    this._manualClose = true;
    this._clearReconnectTimer();
    this._clearPingTimer();
    const ws = this._socket;
    this._socket = null;
    if (ws) {
      this._detachSocket(ws);
      try {
        ws.close();
      } catch (err) {
        this.log?.warn?.(`[capy-device] failed to close socket: ${err?.message || err}`);
      }
    }
    this._reconnectAttempts = 0;
    this._resetStreams();
    this._setState("closed");
  }

  _handleMessage(data) {
    if (typeof data === "string") {
      this._handleControlText(data);
      return;
    }
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      this._handleBinary(data);
      return;
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      data
        .arrayBuffer()
        .then((buf) => {
          if (this._state !== "closed") this._handleBinary(buf);
        })
        .catch((err) => this.log?.warn?.(`[capy-device] failed to read binary frame: ${err?.message || err}`));
      return;
    }
    this.log?.warn?.("[capy-device] ignoring unsupported message payload");
  }

  _handleControlText(text) {
    let frame;
    try {
      frame = decodeControl(text);
    } catch (err) {
      this.log?.warn?.(`[capy-device] invalid control frame: ${err?.message || err}`);
      return;
    }

    switch (frame.type) {
      case "ping":
        this.announce({ type: "pong" });
        break;
      case "pong":
        break;
      case "session-config":
        this.sessionConfig = frame;
        this.emit("session-config", frame);
        if (this._state === "closed") break;
        this.announce({
          type: "workspaces-changed",
          workspaces: this.workspaces || this.hello.workspaces || [],
        });
        this.announce({ type: "ready" });
        this._setState("ready");
        break;
      case "workspaces-changed":
        this.workspaces = Array.isArray(frame.workspaces) ? frame.workspaces : [];
        this.emit("workspaces-changed", frame);
        break;
      case "open":
        this._ensureStream(frame.streamId);
        this.emit("open", frame);
        break;
      case "response":
        this.emit("response", frame);
        break;
      case "close":
        this.emit("close", { streamId: frame.streamId });
        this.streams.delete(frame.streamId);
        break;
      case "reset":
        this.emit("reset", { streamId: frame.streamId, reason: frame.reason });
        this.streams.delete(frame.streamId);
        break;
      case "credit":
        this._handleCredit(frame);
        break;
      default:
        this.log?.warn?.(`[capy-device] unknown control frame type: ${frame.type}`);
    }
  }

  _handleBinary(data) {
    const frame = decodeDataFrame(data);
    if (!frame) {
      this.log?.warn?.("[capy-device] ignoring invalid binary data frame");
      return;
    }
    const stream = this._ensureStream(frame.streamId);
    stream.received += frame.bytes.byteLength;
    this.emit("data", frame);
  }

  _handleCredit(frame) {
    const streamId = frame.streamId;
    const bytes = Number(frame.bytes);
    if (!Number.isInteger(streamId) || streamId < 0 || !Number.isFinite(bytes) || bytes <= 0) {
      return;
    }
    const amount = Math.floor(bytes);
    if (streamId === 0) {
      this.connectionSendWindow = Math.min(MAX_CONNECTION_WINDOW, this.connectionSendWindow + amount);
      this._flushAllStreams();
      return;
    }
    const stream = this.streams.get(streamId);
    if (!stream) return;
    stream.sendWindow = Math.min(MAX_STREAM_WINDOW, stream.sendWindow + amount);
    this._flushStream(streamId);
  }

  _ensureStream(streamId) {
    let stream = this.streams.get(streamId);
    if (!stream) {
      stream = {
        sendWindow: MAX_STREAM_WINDOW,
        received: 0,
        queue: [],
        queuedBytes: 0,
        closePending: false,
      };
      this.streams.set(streamId, stream);
    }
    return stream;
  }

  _flushStream(streamId) {
    const stream = this.streams.get(streamId);
    if (!stream) return;

    while (stream.queue.length > 0 && stream.sendWindow > 0 && this.connectionSendWindow > 0) {
      const head = stream.queue[0];
      const size = Math.min(
        head.byteLength,
        MAX_FRAME_BYTES,
        stream.sendWindow,
        this.connectionSendWindow
      );
      if (size <= 0) break;

      const chunk = head.byteLength === size ? head : head.subarray(0, size);
      const frame = encodeDataFrame(streamId, chunk);
      if (!this._sendBinary(frame)) break;

      stream.sendWindow -= size;
      this.connectionSendWindow -= size;
      stream.queuedBytes -= size;
      if (size === head.byteLength) {
        stream.queue.shift();
      } else {
        stream.queue[0] = head.subarray(size);
      }
    }

    if (stream.queue.length === 0 && stream.closePending) {
      stream.closePending = false;
      this.announce({ type: "close", streamId });
      this.streams.delete(streamId);
    }
  }

  _flushAllStreams() {
    for (const streamId of [...this.streams.keys()]) {
      this._flushStream(streamId);
    }
  }

  _sendText(text) {
    const ws = this._socket;
    if (!ws || ws.readyState !== WS_OPEN) {
      this.log?.warn?.("[capy-device] cannot send control frame: tunnel is not open");
      return false;
    }
    try {
      ws.send(text);
      return true;
    } catch (err) {
      this.log?.warn?.(`[capy-device] failed to send control frame: ${err?.message || err}`);
      return false;
    }
  }

  _sendBinary(frame) {
    const ws = this._socket;
    if (!ws || ws.readyState !== WS_OPEN) {
      this.log?.warn?.("[capy-device] cannot send data frame: tunnel is not open");
      return false;
    }
    try {
      ws.send(frame);
      return true;
    } catch (err) {
      this.log?.warn?.(`[capy-device] failed to send data frame: ${err?.message || err}`);
      return false;
    }
  }

  _resetStreams() {
    this.streams.clear();
    this.connectionSendWindow = MAX_CONNECTION_WINDOW;
  }

  _startPingTimer() {
    this._clearPingTimer();
    const interval = Number(this.pingIntervalMs);
    if (!Number.isFinite(interval) || interval <= 0) return;
    this._pingTimer = setInterval(() => {
      if (this._socket && this._socket.readyState === WS_OPEN) {
        this.announce({ type: "ping" });
      }
    }, interval);
    this._pingTimer.unref?.();
  }

  _clearPingTimer() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.reconnect === false || this._manualClose) return;
    if (this._reconnectTimer) return;
    const base =
      Number.isFinite(this.reconnectBaseMs) && this.reconnectBaseMs >= 0
        ? this.reconnectBaseMs
        : 1000;
    const max =
      Number.isFinite(this.reconnectMaxMs) && this.reconnectMaxMs >= 0
        ? this.reconnectMaxMs
        : 30000;
    const delay = Math.min(max, base * 2 ** this._reconnectAttempts);
    this._reconnectAttempts += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._manualClose || this.reconnect === false) return;
      this.connect();
    }, delay);
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _detachSocket(ws) {
    const listeners = this._socketListeners.get(ws);
    if (!listeners) return;
    ws.removeEventListener("open", listeners.open);
    ws.removeEventListener("message", listeners.message);
    ws.removeEventListener("close", listeners.close);
    ws.removeEventListener("error", listeners.error);
    this._socketListeners.delete(ws);
  }

  _setState(next) {
    if (this._state === next) return;
    this._state = next;
    this.emit("state", next);
  }
}
