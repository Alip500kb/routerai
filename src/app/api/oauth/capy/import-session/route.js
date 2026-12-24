import { NextResponse } from "next/server";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

/**
 * GET /api/oauth/capy/import-session
 *
 * Reads the Capy desktop session from ~/.config/Capy (Electron safeStorage,
 * linux basic_text backend) and reports what the provider would use. Nothing is
 * written: this endpoint is a status / diagnostics probe. To save the session
 * as an OAuth connection use POST /api/oauth/capy { action: "start" }.
 *
 * Response:
 *   { ok, sessionId, userId, orgId, deviceId, worktrees, tokenMint }
 */

const API = "https://api.capy.ai";
const FAPI = "https://clerk.capy.ai";
const ORIGIN = "https://capy.ai";
const CLERK_API_VERSION = "2026-08-20";
const CLERK_JS_VERSION = "6.43.1";
const CHROME_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function capyHome() {
  return process.env.CAPY_HOME || path.join(os.homedir(), ".config", "Capy");
}

function capyDataHome() {
  return process.env.CAPY_DATA_HOME || path.join(os.homedir(), ".capy");
}

function decryptBlob(b64) {
  const raw = Buffer.from(String(b64 || ""), "base64");
  if (raw.length < 3) return raw.toString("utf8");
  if (raw.subarray(0, 3).toString("latin1") !== "v10") return raw.toString("utf8");
  const key = crypto.pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  const d = crypto.createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  d.setAutoPadding(true);
  return Buffer.concat([d.update(raw.subarray(3)), d.final()]).toString("utf8");
}

function readSession() {
  const file = path.join(capyHome(), "session-credential.json");
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  return {
    userId: data.userId,
    sessionId: data.sessionId,
    clientJwt: decryptBlob(data.ciphertext),
    backend: data.backend || null,
  };
}

function readDevice() {
  const file = path.join(capyHome(), "device-credentials.json");
  if (!fs.existsSync(file)) return null;
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  const orgId = Object.keys(data.orgs || {})[0];
  if (!orgId) return null;
  const e = data.orgs[orgId];
  return { orgId, userId: e.userId, deviceId: e.deviceId };
}

function worktreeRoots() {
  const roots = [];
  try {
    const ws = JSON.parse(fs.readFileSync(path.join(capyDataHome(), "device", "workspaces.json"), "utf8"));
    for (const wt of ws.worktrees || []) if (wt?.root && fs.existsSync(wt.root)) roots.push(wt.root);
  } catch { /* no file */ }
  return roots;
}

async function mint(session) {
  const res = await fetch(`${FAPI}/v1/client/sessions/${encodeURIComponent(session.sessionId)}/tokens`, {
    method: "POST",
    headers: {
      Cookie: `__client=${session.clientJwt}`,
      "Content-Type": "application/json",
      Origin: ORIGIN,
      "__clerk_api_version": CLERK_API_VERSION,
      "_clerk_js_version": CLERK_JS_VERSION,
      "User-Agent": CHROME_UA,
    },
    body: "{}",
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`mint ${res.status}: ${text.slice(0, 200)}`);
  const json = JSON.parse(text);
  if (!json?.jwt) throw new Error("mint: no jwt");
  return json.jwt;
}

export async function GET() {
  try {
    const session = readSession();
    const device = readDevice();
    const roots = worktreeRoots();
    let tokenMint = "ok";
    let orgs = null;
    try {
      const jwt = await mint(session);
      const r = await fetch(`${API}/app/organizations`, {
        headers: { Authorization: `Bearer ${jwt}`, Accept: "application/json", "User-Agent": "capy-desktop/0.13.2" },
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) {
        tokenMint = `api ${r.status}`;
      } else {
        const list = await r.json();
        orgs = Array.isArray(list) ? list.map((o) => ({ id: o.id, name: o.name, accessLevel: o.accessLevel })) : null;
      }
    } catch (err) {
      tokenMint = `failed: ${err?.message || err}`;
    }

    return NextResponse.json({
      ok: tokenMint === "ok" && !!device?.orgId && roots.length > 0,
      sessionId: session.sessionId,
      userId: session.userId,
      orgId: device?.orgId || null,
      deviceId: device?.deviceId || null,
      worktrees: roots,
      orgs,
      tokenMint,
      files: {
        session: path.join(capyHome(), "session-credential.json"),
        device: path.join(capyHome(), "device-credentials.json"),
        workspaces: path.join(capyDataHome(), "device", "workspaces.json"),
      },
      notes: [
        "capy is an OAuth provider: POST /api/oauth/capy { action: \"start\" } saves this session as a connection",
        "the executor falls back to these desktop files when no connection row exists",
        "the desktop app must be running so the device tunnel is online",
        "a jam needs a real Capy worktree root on this device (see worktrees[])",
      ],
    });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error?.message || String(error) }, { status: 500 });
  }
}
