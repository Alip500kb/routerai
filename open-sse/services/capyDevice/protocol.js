/**
 * Wire protocol for the Capy desktop device tunnel (contract version 2).
 *
 * Control frames are UTF-8 JSON text frames capped at 64 KiB. Data frames are
 * binary: a 4-byte big-endian stream id followed by 1..65536 payload bytes.
 */

export const MAX_FRAME_BYTES = 65536;
export const MAX_STREAM_WINDOW = 262144;
export const MAX_CONNECTION_WINDOW = 2097152;

export const FRAME_TYPES = [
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
];

const MAX_STREAM_ID = 0xffffffff;

function toUint8Array(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (typeof SharedArrayBuffer !== "undefined" && bytes instanceof SharedArrayBuffer) {
    return new Uint8Array(bytes);
  }
  throw new Error("Data frame payload must be binary");
}

/**
 * Serialize a control frame to JSON, refusing frames over the 64 KiB limit.
 */
export function encodeControl(obj) {
  if (obj === null || typeof obj !== "object") {
    throw new Error("Control frame must be an object");
  }
  let text;
  try {
    text = JSON.stringify(obj);
  } catch (err) {
    throw new Error(`Failed to encode control frame: ${err?.message || err}`);
  }
  if (typeof text !== "string") {
    throw new Error("Control frame is not serializable");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_FRAME_BYTES) {
    throw new Error(`Control frame exceeds ${MAX_FRAME_BYTES} bytes`);
  }
  return text;
}

/**
 * Parse a control frame, requiring a JSON object with a non-empty string type.
 */
export function decodeControl(text) {
  if (typeof text !== "string") {
    throw new Error("Control frame must be a string");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid control frame JSON: ${err?.message || err}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Control frame must be a JSON object");
  }
  if (typeof parsed.type !== "string" || parsed.type.length === 0) {
    throw new Error("Control frame is missing a string type");
  }
  return parsed;
}

/**
 * Encode a binary data frame: 4-byte big-endian stream id + payload.
 */
export function encodeDataFrame(streamId, bytes) {
  if (!Number.isInteger(streamId) || streamId < 1 || streamId > MAX_STREAM_ID) {
    throw new Error(`Invalid stream id: ${streamId}`);
  }
  const payload = toUint8Array(bytes);
  if (payload.byteLength < 1 || payload.byteLength > MAX_FRAME_BYTES) {
    throw new Error(`Invalid data frame payload length: ${payload.byteLength}`);
  }
  const frame = new Uint8Array(4 + payload.byteLength);
  frame[0] = (streamId >>> 24) & 0xff;
  frame[1] = (streamId >>> 16) & 0xff;
  frame[2] = (streamId >>> 8) & 0xff;
  frame[3] = streamId & 0xff;
  frame.set(payload, 4);
  return frame;
}

/**
 * Decode a binary data frame. Returns null for anything malformed or out of
 * bounds so callers can drop the frame without throwing.
 */
export function decodeDataFrame(buf) {
  let view;
  if (buf instanceof Uint8Array) {
    view = buf;
  } else if (ArrayBuffer.isView(buf)) {
    view = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } else if (buf instanceof ArrayBuffer) {
    view = new Uint8Array(buf);
  } else if (typeof SharedArrayBuffer !== "undefined" && buf instanceof SharedArrayBuffer) {
    view = new Uint8Array(buf);
  } else {
    return null;
  }
  if (view.byteLength < 5 || view.byteLength > 4 + MAX_FRAME_BYTES) return null;
  const streamId = ((view[0] << 24) | (view[1] << 16) | (view[2] << 8) | view[3]) >>> 0;
  if (streamId === 0) return null;
  const bytes = new Uint8Array(view.byteLength - 4);
  bytes.set(view.subarray(4));
  return { streamId, bytes };
}
