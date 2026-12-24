import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetProcessState,
  runProcessHandler,
} from "../../open-sse/services/capyDevice/handlers-process.js";

let workspaceRoot;

beforeAll(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "capy-device-process-"));
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true });
});

afterEach(() => {
  resetProcessState();
});

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

describe("runProcessHandler — bash", () => {
  it("runs a command and returns stdout with exitCode 0", async () => {
    const result = await runProcessHandler({
      handler: "bash",
      params: { command: "echo hello-capy" },
      workspaceRoot,
    });

    expect(result.kind).toBe("bash");
    expect(result.stdout.trim()).toBe("hello-capy");
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.isError).toBe(false);
    expect(typeof result.durationMs).toBe("number");
  });

  it("reports non-zero exit codes as errors", async () => {
    const result = await runProcessHandler({
      handler: "bash",
      params: { command: "echo boom >&2; exit 3" },
      workspaceRoot,
    });

    expect(result.kind).toBe("bash");
    expect(result.exitCode).toBe(3);
    expect(result.isError).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.stderr).toContain("boom");
  });

  it("times out long-running commands", async () => {
    const result = await runProcessHandler({
      handler: "bash",
      params: { command: "sleep 5", timeoutSeconds: 0.2 },
      workspaceRoot,
    });

    expect(result.kind).toBe("bash");
    expect(result.timedOut).toBe(true);
    expect(result.isError).toBe(true);
  }, 15000);

  it("uses cwd when provided and falls back to workspaceRoot", async () => {
    const result = await runProcessHandler({
      handler: "bash",
      params: { command: "pwd" },
      cwd: workspaceRoot,
      workspaceRoot: "/nonexistent-fallback",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(workspaceRoot);
  });
});

describe("runProcessHandler — bash_output and bash_tail", () => {
  it("returns captured output and tail after a run", async () => {
    const operationId = "op-output-test";
    const result = await runProcessHandler({
      handler: "bash",
      params: { command: "echo out-line; echo err-line >&2", operationId },
      workspaceRoot,
    });

    const combined = `${result.stdout}${result.stderr}`;
    expect(combined).toContain("out-line");
    expect(combined).toContain("err-line");

    const output = await runProcessHandler({
      handler: "bash_output",
      params: { operationId },
      workspaceRoot,
    });
    expect(output).toEqual({ kind: "output", output: combined });

    const tail = await runProcessHandler({
      handler: "bash_tail",
      params: { operationId, chars: 8 },
      workspaceRoot,
    });
    expect(tail.kind).toBe("tail");
    expect(tail.text).toBe(combined.slice(-8));
    expect(tail.bytes).toBe(Buffer.byteLength(tail.text));
  });

  it("returns not-running for unknown operations", async () => {
    const output = await runProcessHandler({
      handler: "bash_output",
      params: { operationId: "missing-op" },
      workspaceRoot,
    });
    expect(output).toEqual({ kind: "not-running" });

    const tail = await runProcessHandler({
      handler: "bash_tail",
      params: { operationId: "missing-op", chars: 10 },
      workspaceRoot,
    });
    expect(tail).toEqual({ kind: "not-running" });
  });
});

describe("runProcessHandler — detached", () => {
  it("spawns, probes, and kills a detached process", async () => {
    const operationId = "detached-test-1";
    const spawned = await runProcessHandler({
      handler: "detached",
      params: { command: "sleep 5", operationId },
      workspaceRoot,
    });

    expect(spawned.kind).toBe("detached");
    expect(spawned.operationId).toBe(operationId);
    expect(typeof spawned.pid).toBe("number");
    expect(spawned.pid).toBeGreaterThan(0);

    const probeRunning = await runProcessHandler({
      handler: "detached_probe",
      params: { operationId },
      workspaceRoot,
    });
    expect(probeRunning).toEqual({ kind: "detached_probe", running: true });

    const killed = await runProcessHandler({
      handler: "detached_kill",
      params: { operationId },
      workspaceRoot,
    });
    expect(killed).toEqual({ kind: "detached_kill", ok: true });

    const stopped = await waitFor(async () => {
      const probe = await runProcessHandler({
        handler: "detached_probe",
        params: { operationId },
        workspaceRoot,
      });
      return probe.running === false;
    });
    expect(stopped).toBe(true);
  });

  it("reports unknown detached operations as not running", async () => {
    const probe = await runProcessHandler({
      handler: "detached_probe",
      params: { operationId: "nope" },
      workspaceRoot,
    });
    expect(probe).toEqual({ kind: "detached_probe", running: false });

    const kill = await runProcessHandler({
      handler: "detached_kill",
      params: { operationId: "nope" },
      workspaceRoot,
    });
    expect(kill).toEqual({ kind: "detached_kill", ok: false });
  });
});

describe("runProcessHandler — misc handlers", () => {
  it("returns null for unknown handlers", async () => {
    const result = await runProcessHandler({
      handler: "definitely_not_a_handler",
      params: {},
      workspaceRoot,
    });
    expect(result).toBeNull();
  });

  it("stores env_scope values and returns the count", async () => {
    const result = await runProcessHandler({
      handler: "env_scope",
      params: { scope: "session-1", values: { FOO: "bar", BAZ: "qux" } },
      workspaceRoot,
    });
    expect(result).toEqual({ kind: "env_scope", count: 2 });
  });

  it("returns minimal ports, terminal, and memory responses", async () => {
    expect(await runProcessHandler({ handler: "ports", workspaceRoot })).toEqual({
      kind: "ports",
      ports: [],
    });
    expect(await runProcessHandler({ handler: "terminal_sessions", workspaceRoot })).toEqual({
      kind: "terminal_sessions",
      sessions: [],
    });
    for (const handler of ["terminal_token", "terminal_token_v2"]) {
      expect(await runProcessHandler({ handler, workspaceRoot })).toEqual({
        kind: "error",
        message: "terminal is not available on headless device",
      });
    }
    for (const handler of ["memory_save", "memory_save_v2"]) {
      expect(await runProcessHandler({ handler, workspaceRoot })).toEqual({
        kind: "error",
        message: "memory is not available on headless device",
      });
    }
  });
});
