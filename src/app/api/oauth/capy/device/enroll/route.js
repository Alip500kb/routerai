import { NextResponse } from "next/server";
import {
  ensureTunnelController,
  pollEnrollment,
  startEnrollment,
  startTunnel,
  writeDeviceCredentials,
} from "open-sse/services/capyDevice/enroll.js";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * POST /api/oauth/capy/device/enroll
 * Starts the Capy device-code flow and returns the user code + verification URL.
 *
 * GET /api/oauth/capy/device/enroll?deviceCode=...&hostname=...
 * Polls the device-code endpoint. On approval the device credentials are saved
 * to <DATA_DIR>/capy-device.json and the route answers with the enrolled ids.
 */
export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const result = await startEnrollment({
      hostname: body?.hostname || undefined,
      os: body?.os || undefined,
      arch: body?.arch || undefined,
    });
    return NextResponse.json(result, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || String(error) },
      { status: 500, headers: NO_STORE }
    );
  }
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const deviceCode = searchParams.get("deviceCode");
    if (!deviceCode) {
      return NextResponse.json(
        { error: "deviceCode is required" },
        { status: 400, headers: NO_STORE }
      );
    }

    const result = await pollEnrollment(deviceCode);
    if (result?.status === "approved" && result?.enrolled) {
      const hostname = searchParams.get("hostname") || "xrouter";
      const creds = {
        deviceId: result.enrolled.device.id,
        deviceToken: result.enrolled.token,
        orgId: result.enrolled.orgId,
        hostname,
        createdAt: new Date().toISOString(),
      };
      writeDeviceCredentials(creds);
      await ensureTunnelController();
      const started = await startTunnel();
      return NextResponse.json(
        {
          status: "approved",
          deviceId: creds.deviceId,
          orgId: creds.orgId,
          orgName: result.orgName,
          tunnelState: started?.state || null,
        },
        { headers: NO_STORE }
      );
    }

    return NextResponse.json(result, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || String(error) },
      { status: 500, headers: NO_STORE }
    );
  }
}
