import { NextResponse } from "next/server";
import { ensureDeviceReady } from "open-sse/services/capyDevice/enroll.js";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
  try {
    return NextResponse.json(await ensureDeviceReady(), { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || String(error) },
      { status: 500, headers: NO_STORE }
    );
  }
}
