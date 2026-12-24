import { NextResponse } from "next/server";
import {
  completeCapyBrowserLogin,
  completeCapyBrowserLoginWithClientToken,
  getCapyBrowserLoginStatus,
  parseCapyCallbackUrl,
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
 * - POST /api/oauth/capy { action: "complete", callbackUrl }
 *                                        -> finishes the login from the
 *                                           `capy://app/?...` callback URL the
 *                                           user's browser landed on (remote /
 *                                           server deployments where the local
 *                                           protocol handler is unreachable).
 * - POST /api/oauth/capy { action: "complete", clientToken }
 *                                        -> finishes the login from the Clerk
 *                                           `__client` cookie copied out of the
 *                                           user's browser (remote/server
 *                                           deployments).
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

    if (action === "complete") {
      const clientToken = body?.clientToken || body?.token || null;
      if (clientToken) {
        const result = await completeCapyBrowserLoginWithClientToken(clientToken, {
          reconnectConnectionId: body?.reconnectConnectionId || null,
        });
        return NextResponse.json({ ok: true, result });
      }
      const params = parseCapyCallbackUrl(body?.callbackUrl || body?.url || "");
      const result = await completeCapyBrowserLogin(params);
      return NextResponse.json({ ok: true, result });
    }

    return NextResponse.json(
      { error: "Capy OAuth supports actions: authorize, status, complete." },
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
