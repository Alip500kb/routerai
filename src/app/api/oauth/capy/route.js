import { NextResponse } from "next/server";
import {
  getCapyBrowserLoginStatus,
  startCapyBrowserLogin,
} from "@/lib/oauth/services/capy.js";

export const dynamic = "force-dynamic";

/**
 * Capy OAuth API (browser-tab login, no desktop app).
 * - GET  /api/oauth/capy?signInId=<id>   -> pending login status (modal polls)
 * - POST /api/oauth/capy { action: "authorize", origin, reconnectConnectionId? }
 *                                        -> starts a Clerk OAuth sign-in and
 *                                           returns { signInId, url } to open
 *                                           in a browser tab.
 */
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const status = getCapyBrowserLoginStatus(searchParams.get("signInId"));
    return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error?.message || String(error) },
      { status: 500 }
    );
  }
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const action = body?.action || "authorize";

    if (action === "status") {
      const status = getCapyBrowserLoginStatus(body?.signInId || null);
      return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
    }

    if (action === "authorize" || action === "start") {
      const origin = body?.origin || new URL(request.url).origin;
      const result = await startCapyBrowserLogin({
        origin,
        reconnectConnectionId: body?.reconnectConnectionId || null,
      });
      return NextResponse.json(result);
    }

    return NextResponse.json(
      { error: "Capy OAuth supports actions: authorize, status." },
      { status: 400 }
    );
  } catch (error) {
    const status = error?.code === "RECONNECT_NOT_FOUND" ? 404 : 500;
    return NextResponse.json(
      { error: error?.message || "Failed to start Capy login" },
      { status }
    );
  }
}
