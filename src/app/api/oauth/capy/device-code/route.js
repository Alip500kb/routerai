import { NextResponse } from "next/server";

/**
 * GET /api/oauth/capy/device-code
 *
 * Starts Capy's device-code login (POST https://api.capy.ai/app/devices/code).
 * Measured on capy-desktop 0.13.2: the endpoint needs no auth, but `os` must be
 * "linux" | "darwin" | "win32" and `arch` must be "x86_64" | "arm64" — "x64"
 * answers a bare 400.
 *
 * Returns the user code + verification URL the operator opens in a browser.
 * Poll status at /api/oauth/capy/device-code?deviceCode=... (POST /devices/code/poll).
 */

const API = "https://api.capy.ai";
const UA = "capy-desktop/0.13.2";
const ORIGIN = "https://capy.ai";

function currentOs() {
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "win32") return "win32";
  return "linux";
}

function currentArch() {
  return process.arch === "arm64" ? "arm64" : "x86_64";
}

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const deviceCode = searchParams.get("deviceCode");
  try {
    if (deviceCode) {
      const res = await fetch(`${API}/app/devices/code/poll`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN, "User-Agent": UA },
        body: JSON.stringify({ deviceCode }),
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* plain */ }
      return NextResponse.json({ status: res.status, ...(json || { raw: text.slice(0, 400) }) });
    }

    const res = await fetch(`${API}/app/devices/code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN, "User-Agent": UA },
      body: JSON.stringify({ hostname: process.env.HOSTNAME || "localhost", os: currentOs(), arch: currentArch() }),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* plain */ }
    if (!res.ok) {
      return NextResponse.json({ error: `devices/code ${res.status}`, raw: text.slice(0, 400) }, { status: res.status });
    }
    return NextResponse.json({
      ...json,
      hint: "Buka verificationUrl di browser lalu setujui; cek status lewat ?deviceCode=...",
    });
  } catch (error) {
    return NextResponse.json({ error: error?.message || String(error) }, { status: 500 });
  }
}
