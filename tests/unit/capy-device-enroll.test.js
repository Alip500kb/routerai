import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// getWritableDataDir() caches the first writable candidate, so point DATA_DIR
// at a throwaway directory before the module is imported.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-capy-device-"));
process.env.DATA_DIR = dataDir;

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

const {
  startEnrollment,
  pollEnrollment,
  readDeviceCredentials,
  writeDeviceCredentials,
  clearDeviceCredentials,
  setTunnelController,
  ensureTunnelController,
  ensureDeviceReady,
  startTunnel,
  stopTunnel,
  getDeviceStatus,
  resetEnrollmentState,
} = await import("../../open-sse/services/capyDevice/enroll.js");

const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const credentialsFile = path.join(dataDir, "capy-device.json");

const sampleCreds = {
  deviceId: "dev_1",
  deviceToken: "tok_1",
  orgId: "org_1",
  hostname: "box-1",
  createdAt: "2026-12-24T00:00:00.000Z",
};

function makeController() {
  const internal = {
    state: "stopped",
    lastError: null,
    worktrees: [{ id: "wt-1" }, { id: "wt-2" }],
  };
  return {
    internal,
    start: vi.fn(async () => {
      internal.state = "connected";
    }),
    stop: vi.fn(async () => {
      internal.state = "stopped";
    }),
    status: vi.fn(() => ({
      state: internal.state,
      lastError: internal.lastError,
      worktrees: internal.worktrees,
    })),
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  resetEnrollmentState();
  fs.rmSync(credentialsFile, { force: true });
});

afterAll(() => {
  vi.unstubAllGlobals();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("capy device enrollment API client", () => {
  it("startEnrollment posts the measured device-code request shape", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonRes({
        userCode: "ABCD-1234",
        deviceCode: "dev-code-1",
        verificationUrl: "https://capy.ai/device",
        expiresInSeconds: 600,
        pollIntervalSeconds: 5,
      })
    );

    const result = await startEnrollment({ hostname: "box-1", os: "linux", arch: "arm64" });

    expect(result).toEqual({
      userCode: "ABCD-1234",
      deviceCode: "dev-code-1",
      verificationUrl: "https://capy.ai/device",
      expiresInSeconds: 600,
      pollIntervalSeconds: 5,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.capy.ai/app/devices/code");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Origin: "https://capy.ai",
      "User-Agent": "capy-desktop/0.13.2",
      Accept: "application/json",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(init.body)).toEqual({
      hostname: "box-1",
      os: "linux",
      arch: "arm64",
    });
  });

  it("startEnrollment defaults hostname, os and arch", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ deviceCode: "d", userCode: "u" }));

    await startEnrollment();

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.hostname).toBe(os.hostname());
    expect(body.os).toBe(
      process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux"
    );
    expect(body.arch).toBe(process.arch === "arm64" ? "arm64" : "x86_64");
  });

  it("startEnrollment throws with status and body snippet on non-OK", async () => {
    fetchMock.mockResolvedValueOnce(new Response("bad arch x64", { status: 400 }));

    await expect(startEnrollment({ os: "linux", arch: "x86_64" })).rejects.toThrow(
      /400[\s\S]*bad arch x64/
    );
  });

  it("pollEnrollment posts deviceCode and returns pending", async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ status: "pending" }));

    const result = await pollEnrollment("dev-code-1");

    expect(result).toEqual({ status: "pending" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.capy.ai/app/devices/code/poll");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Origin: "https://capy.ai",
      "User-Agent": "capy-desktop/0.13.2",
      Accept: "application/json",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(init.body)).toEqual({ deviceCode: "dev-code-1" });
  });

  it("pollEnrollment returns the approved payload", async () => {
    const approved = {
      status: "approved",
      orgName: "Acme",
      enrolled: { orgId: "org_1", device: { id: "dev_1" }, token: "tok_1" },
    };
    fetchMock.mockResolvedValueOnce(jsonRes(approved));

    await expect(pollEnrollment("dev-code-1")).resolves.toEqual(approved);
  });

  it("pollEnrollment throws on non-OK", async () => {
    fetchMock.mockResolvedValueOnce(new Response("upstream down", { status: 502 }));

    await expect(pollEnrollment("dev-code-1")).rejects.toThrow(/502[\s\S]*upstream down/);
  });
});

describe("capy device credentials", () => {
  it("writeDeviceCredentials / readDeviceCredentials roundtrip with 0600 mode", () => {
    expect(readDeviceCredentials()).toBeNull();

    writeDeviceCredentials(sampleCreds);

    expect(readDeviceCredentials()).toEqual(sampleCreds);
    expect(fs.existsSync(credentialsFile)).toBe(true);
    expect(fs.statSync(credentialsFile).mode & 0o777).toBe(0o600);

    clearDeviceCredentials();
    expect(readDeviceCredentials()).toBeNull();
    // Best effort: clearing twice must not throw.
    expect(() => clearDeviceCredentials()).not.toThrow();
  });

  it("readDeviceCredentials returns null for corrupt JSON", () => {
    fs.writeFileSync(credentialsFile, "{not json", { mode: 0o600 });
    expect(readDeviceCredentials()).toBeNull();
  });
});

describe("capy device status and tunnel", () => {
  it("getDeviceStatus reports unenrolled state and not-wired tunnel", () => {
    expect(getDeviceStatus()).toEqual({
      enrolled: false,
      deviceId: null,
      orgId: null,
      hostname: null,
      tunnelState: "not-wired",
      lastError: null,
      worktrees: [],
    });
  });

  it("getDeviceStatus reports enrolled credentials", () => {
    writeDeviceCredentials(sampleCreds);

    const status = getDeviceStatus();

    expect(status.enrolled).toBe(true);
    expect(status.deviceId).toBe("dev_1");
    expect(status.orgId).toBe("org_1");
    expect(status.hostname).toBe("box-1");
    expect(status.tunnelState).toBe("not-wired");
  });

  it("startTunnel / stopTunnel drive the controller and surface status", async () => {
    const controller = makeController();
    setTunnelController(controller);

    expect(getDeviceStatus().tunnelState).toBe("stopped");
    expect(getDeviceStatus().worktrees).toHaveLength(2);

    const started = await startTunnel();
    expect(controller.start).toHaveBeenCalledTimes(1);
    expect(started).toEqual({ ok: true, state: "connected" });
    expect(getDeviceStatus().tunnelState).toBe("connected");

    const stopped = await stopTunnel();
    expect(controller.stop).toHaveBeenCalledTimes(1);
    expect(stopped).toEqual({ ok: true, state: "stopped" });
    expect(getDeviceStatus().tunnelState).toBe("stopped");
  });

  it("startTunnel / stopTunnel report not-wired without a controller", async () => {
    await expect(startTunnel()).resolves.toEqual({ ok: false, state: "not-wired" });
    await expect(stopTunnel()).resolves.toEqual({ ok: false, state: "not-wired" });
    expect(getDeviceStatus().tunnelState).toBe("not-wired");
  });

  it("startTunnel captures controller errors", async () => {
    const controller = makeController();
    controller.start.mockRejectedValueOnce(new Error("tunnel boom"));
    setTunnelController(controller);

    const result = await startTunnel();

    expect(result.ok).toBe(false);
    expect(result.state).toBe("error");
    const status = getDeviceStatus();
    expect(status.tunnelState).toBe("error");
    expect(status.lastError).toBe("tunnel boom");
  });

  it("getDeviceStatus surfaces controller lastError and worktrees", () => {
    const controller = makeController();
    controller.internal.state = "error";
    controller.internal.lastError = "handshake failed";
    controller.internal.worktrees = [{ id: "wt-9" }];
    setTunnelController(controller);

    const status = getDeviceStatus();

    expect(status.tunnelState).toBe("error");
    expect(status.lastError).toBe("handshake failed");
    expect(status.worktrees).toEqual([{ id: "wt-9" }]);
  });

  it("setTunnelController(null) returns to not-wired", () => {
    setTunnelController(makeController());
    expect(getDeviceStatus().tunnelState).toBe("stopped");

    setTunnelController(null);

    expect(getDeviceStatus().tunnelState).toBe("not-wired");
    expect(getDeviceStatus().worktrees).toEqual([]);
  });

  it("ensureTunnelController installs the controller module when none is wired", async () => {
    const controller = makeController();
    const loadModule = vi.fn(async () => ({
      installHeadlessDeviceController: () => setTunnelController(controller),
    }));

    await expect(ensureTunnelController({ loadModule })).resolves.toBe(true);

    expect(loadModule).toHaveBeenCalledTimes(1);
    expect(loadModule.mock.calls[0][0]).toMatch(/open-sse[\\/]services[\\/]capyDevice[\\/]index\.js$/);
    expect(getDeviceStatus().tunnelState).toBe("stopped");
  });

  it("ensureTunnelController surfaces module load failures", async () => {
    const loadModule = vi.fn(async () => {
      throw new Error("Cannot find package 'ws'");
    });

    await expect(ensureTunnelController({ loadModule })).resolves.toBe(false);

    const status = getDeviceStatus();
    expect(status.tunnelState).toBe("not-wired");
    expect(status.lastError).toBe("Cannot find package 'ws'");
  });

  it("ensureDeviceReady auto-starts the tunnel once when credentials exist", async () => {
    writeDeviceCredentials(sampleCreds);
    const controller = makeController();
    setTunnelController(controller);

    const status = await ensureDeviceReady();

    expect(controller.start).toHaveBeenCalledTimes(1);
    expect(status.tunnelState).toBe("connected");

    await ensureDeviceReady();
    expect(controller.start).toHaveBeenCalledTimes(1);
  });

  it("ensureDeviceReady does not start the tunnel without credentials", async () => {
    const controller = makeController();
    setTunnelController(controller);

    const status = await ensureDeviceReady();

    expect(controller.start).not.toHaveBeenCalled();
    expect(status.enrolled).toBe(false);
    expect(status.tunnelState).toBe("stopped");
  });

  it("ensureDeviceReady does not restart after a manual stop", async () => {
    writeDeviceCredentials(sampleCreds);
    const controller = makeController();
    setTunnelController(controller);
    await stopTunnel();
    controller.start.mockClear();

    const status = await ensureDeviceReady();

    expect(controller.start).not.toHaveBeenCalled();
    expect(status.tunnelState).toBe("stopped");
  });
});
