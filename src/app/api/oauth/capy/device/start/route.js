import { NextResponse } from "next/server";
import { ensureTunnelController, startTunnel } from "open-sse/services/capyDevice/enroll.js";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST() {
  try {
    await ensureTunnelController();
    return NextResponse.json(await startTunnel(), { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || String(error) },
      { status: 500, headers: NO_STORE }
    );
  }
}
