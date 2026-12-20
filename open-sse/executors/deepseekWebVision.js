/**
 * DeepSeek Web vision bridge.
 *
 * The chat.deepseek.com web client has no OpenAI-style image blocks. An image
 * goes through the file service first:
 *
 *   POST /api/v0/file/upload_file   (multipart, PoW header for that target path,
 *                                    X-File-Size / X-Model-Type / X-Thinking-Enabled)
 *     -> data.biz_data.id = "file-<uuid>"
 *   GET  /api/v0/file/fetch_files?file_ids=...   (poll until status SUCCESS,
 *                                    audit_result must not be fail/reject/block)
 *   POST /api/v0/chat/completion    body.ref_file_ids = ["file-<uuid>", ...]
 *
 * Everything in this module is pure except `uploadImage` / `waitForFiles`,
 * which take the executor's own PoW + fetch helpers so they keep the same
 * session, proxy and header set as the chat calls.
 */

export const VISION_MAX_IMAGES = 8;
export const VISION_MAX_BYTES = 10 * 1024 * 1024;
export const VISION_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

const IMAGE_BLOCK_TYPES = new Set(["image_url", "image", "input_image"]);

function asUrl(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.url === "string") return value.url;
  return null;
}

/**
 * URL (or data URI) carried by one content block, or null when the block is
 * not an image. Accepts the OpenAI `image_url` shape (string or {url}), the
 * legacy `{type:"image", image_url}`, the Responses `input_image`, and the
 * Claude `{type:"image", source:{type:"base64", media_type, data}}` block.
 */
export function imageUrlOf(block) {
  if (!block || typeof block !== "object") return null;
  if (!IMAGE_BLOCK_TYPES.has(block.type)) return null;

  const direct = asUrl(block.image_url) || asUrl(block.imageUrl);
  if (direct) return direct;

  const src = block.source;
  if (src && typeof src === "object") {
    if (src.type === "base64" && typeof src.data === "string" && src.data) {
      return `data:${src.media_type || "image/png"};base64,${src.data}`;
    }
    if (src.type === "url" && typeof src.url === "string" && src.url) return src.url;
  }
  return null;
}

import crypto from "node:crypto";

/** Short content fingerprint for an image URL / data URI. */
export function imageRef(url) {
  return crypto.createHash("sha256").update(String(url || "")).digest("hex").slice(0, 8);
}

/**
 * Replace every image block with a text marker and collect the images in
 * document order. The marker is what the model sees in the prompt; the index
 * is stable across turns because it follows message order, and the `ref` makes
 * two different images in the same thread distinguishable in the transcript.
 *
 * Returns `{ messages, images }` where `images` is `[{ marker, ref, url }]`.
 */
export function rewriteVisionMessages(messages) {
  let counter = 0;
  const images = [];
  const out = [];
  for (const m of messages || []) {
    if (!m || typeof m !== "object" || !Array.isArray(m.content)) {
      out.push(m);
      continue;
    }
    const parts = [];
    let changed = false;
    for (const block of m.content) {
      const url = imageUrlOf(block);
      if (!url) {
        parts.push(block);
        continue;
      }
      counter += 1;
      const ref = imageRef(url);
      const marker = `[Attached image ${counter}; ref=${ref}]`;
      images.push({ marker, ref, url });
      parts.push({ type: "text", text: marker });
      changed = true;
    }
    out.push(changed ? { ...m, content: parts } : m);
  }
  return { messages: out, images };
}

/**
 * Image fingerprints carried by a message's content blocks, in order. Used by
 * the conversation key so an image-only thread is not mapped to the shared
 * "default" bucket, and two different images do not hash to the same thread.
 */
export function imageRefsOf(content) {
  if (!Array.isArray(content)) return [];
  const refs = [];
  for (const block of content) {
    const url = imageUrlOf(block);
    if (url) refs.push(imageRef(url));
  }
  return refs;
}

/** Markers that appear in a prompt text, in image order, unique. */
export function markersInText(text, images) {
  const body = String(text || "");
  const out = [];
  const seen = new Set();
  for (const img of images || []) {
    if (seen.has(img.marker)) continue;
    if (body.includes(img.marker)) {
      seen.add(img.marker);
      out.push(img);
    }
  }
  return out;
}

/** Uploaded file ids for the images that the outgoing prompt actually shows. */
export function fileIdsForPrompt(text, images, markerToFileId) {
  return markersInText(text, images)
    .map((img) => markerToFileId.get(img.marker))
    .filter((id) => typeof id === "string" && id.length > 0);
}

/**
 * Turn an image URL into bytes + a sniffed MIME. Data URIs are decoded here;
 * remote URLs go through the shared SSRF-guarded fetcher.
 *
 * @returns {Promise<{buffer: Buffer, mime: string}|null>}
 */
export async function loadImageBytes(url, { fetchImageAsBase64, parseDataUri, maxBytes = VISION_MAX_BYTES } = {}) {
  if (typeof url !== "string" || !url) return null;

  if (url.startsWith("data:")) {
    const parsed = parseDataUri ? parseDataUri(url) : null;
    if (!parsed || !parsed.base64) return null;
    const buffer = Buffer.from(parsed.base64, "base64");
    if (!buffer.length || buffer.length > maxBytes) return null;
    const mime = sniffMime(buffer) || String(parsed.mimeType || "image/png").toLowerCase();
    if (!mime.startsWith("image/")) return null;
    return { buffer, mime };
  }

  if (url.startsWith("http://") || url.startsWith("https://")) {
    const fetched = await fetchImageAsBase64(url, { maxBytes });
    if (!fetched || typeof fetched.url !== "string") return null;
    const parsed = parseDataUri ? parseDataUri(fetched.url) : null;
    if (!parsed || !parsed.base64) return null;
    const buffer = Buffer.from(parsed.base64, "base64");
    if (!buffer.length || buffer.length > maxBytes) return null;
    const mime = sniffMime(buffer) || String(fetched.mimeType || "image/png").toLowerCase();
    if (!mime.startsWith("image/")) return null;
    return { buffer, mime };
  }

  return null;
}

/** Magic-byte MIME sniff (the declared MIME is not trusted). */
export function sniffMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "image/gif";
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
      && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return "image/webp";
  if (buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
  return null;
}

/** File extension for the multipart filename (the web client uses the same). */
export function extensionForMime(mime) {
  switch (String(mime || "").toLowerCase()) {
    case "image/png": return "png";
    case "image/jpeg": return "jpg";
    case "image/webp": return "webp";
    case "image/gif": return "gif";
    case "image/bmp": return "bmp";
    default: return "png";
  }
}

/**
 * Bounded digest -> file id cache. A file id is scoped to the DeepSeek account
 * (access token), so the key carries the token; an id from one account is not
 * valid for another.
 */
export class VisionFileCache {
  constructor({ max = 200, ttlMs = 45 * 60 * 1000 } = {}) {
    this.max = max;
    this.ttlMs = ttlMs;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > this.ttlMs) {
      this.map.delete(key);
      return null;
    }
    return entry.fileId;
  }

  set(key, fileId) {
    if (this.map.size >= this.max) {
      const first = this.map.keys().next().value;
      if (first !== undefined) this.map.delete(first);
    }
    this.map.set(key, { fileId, at: Date.now() });
  }

  delete(key) {
    this.map.delete(key);
  }
}
