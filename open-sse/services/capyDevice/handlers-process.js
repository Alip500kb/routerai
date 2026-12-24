import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const MAX_OUTPUT_BYTES = 512 * 1024;
const TRUNCATED_SUFFIX = "\n...[truncated]";
const DEFAULT_TIMEOUT_SECONDS = 120;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 600;
const DEFAULT_TAIL_CHARS = 2000;

const operations = new Map();
const detachedOperations = new Map();
const envScopes = new Map();

function buildEnv() {
  return {
    ...process.env,
    PS1: "",
    NO_COLOR: "1",
    TERM: "dumb",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    PAGER: "cat",
    GIT_PAGER: "cat",
    GH_PAGER: "cat",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  };
}

function createOutputCollector(limit = MAX_OUTPUT_BYTES) {
  const chunks = [];
  let size = 0;
  let truncated = false;

  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      if (size >= limit) {
        truncated = true;
        return;
      }
      const remaining = limit - size;
      if (chunk.length > remaining) {
        chunks.push(Buffer.from(chunk.subarray(0, remaining)));
        size += remaining;
        truncated = true;
      } else {
        chunks.push(Buffer.from(chunk));
        size += chunk.length;
      }
    },
    toString() {
      const text = Buffer.concat(chunks, size).toString("utf8");
      return truncated ? text + TRUNCATED_SUFFIX : text;
    },
  };
}

function normalizeTimeoutSeconds(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TIMEOUT_SECONDS;
  return Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, parsed));
}

function resolveOperationId(params) {
  return typeof params.operationId === "string" && params.operationId
    ? params.operationId
    : randomUUID();
}

function killProcessTree(child, signal = "SIGKILL") {
  if (!child || !child.pid) return false;
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch {
    try {
      return child.kill(signal);
    } catch {
      return false;
    }
  }
}

function probePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPid(pid, signal = "SIGTERM") {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

function runBash({ params, cwd, workspaceRoot, log }) {
  const command = typeof params.command === "string" ? params.command : "";
  const timeoutSeconds = normalizeTimeoutSeconds(params.timeoutSeconds);
  const operationId = resolveOperationId(params);
  const startedAt = Date.now();
  const workingDir = cwd || workspaceRoot || process.cwd();

  const stdoutCollector = createOutputCollector();
  const stderrCollector = createOutputCollector();

  const entry = {
    stdout: "",
    stderr: "",
    running: true,
    exitCode: null,
    startedAt,
    timedOut: false,
    child: null,
  };
  operations.set(operationId, entry);

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer = null;

    let child;
    try {
      child = spawn("/bin/bash", ["-lc", command], {
        cwd: workingDir,
        env: buildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (error) {
      entry.running = false;
      entry.stderr = String(error?.message || error);
      if (typeof log === "function") log(`[capyDevice] bash spawn failed: ${entry.stderr}`);
      resolve({
        kind: "bash",
        stdout: "",
        stderr: entry.stderr,
        exitCode: null,
        durationMs: Date.now() - startedAt,
        timedOut: false,
        isError: true,
      });
      return;
    }

    entry.child = child;

    const finish = (exitCode, extraStderr = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (extraStderr) {
        stderrCollector.push(Buffer.from(extraStderr, "utf8"));
      }
      entry.stdout = stdoutCollector.toString();
      entry.stderr = stderrCollector.toString();
      entry.exitCode = exitCode ?? null;
      entry.running = false;
      entry.timedOut = timedOut;
      entry.child = null;
      const durationMs = Date.now() - startedAt;
      resolve({
        kind: "bash",
        stdout: entry.stdout,
        stderr: entry.stderr,
        exitCode: exitCode ?? null,
        durationMs,
        timedOut,
        isError: (exitCode ?? null) !== 0 || timedOut,
      });
    };

    child.stdout?.on("data", (chunk) => {
      stdoutCollector.push(chunk);
      entry.stdout = stdoutCollector.toString();
    });

    child.stderr?.on("data", (chunk) => {
      stderrCollector.push(chunk);
      entry.stderr = stderrCollector.toString();
    });

    child.on("error", (error) => {
      finish(null, String(error?.message || error));
    });

    child.on("close", (code) => {
      finish(code);
    });

    timer = setTimeout(() => {
      timedOut = true;
      entry.timedOut = true;
      killProcessTree(child, "SIGKILL");
    }, timeoutSeconds * 1000);
  });
}

function handleBashOutput(params) {
  const entry = operations.get(params.operationId);
  if (!entry) return { kind: "not-running" };
  return { kind: "output", output: `${entry.stdout || ""}${entry.stderr || ""}` };
}

function handleBashTail(params) {
  const entry = operations.get(params.operationId);
  if (!entry) return { kind: "not-running" };
  const combined = `${entry.stdout || ""}${entry.stderr || ""}`;
  const requested = Number(params.chars);
  const chars = Number.isFinite(requested) && requested > 0
    ? Math.floor(requested)
    : DEFAULT_TAIL_CHARS;
  const text = combined.slice(-chars);
  return { kind: "tail", text, bytes: Buffer.byteLength(text) };
}

function handleDetached({ params, cwd, workspaceRoot, log }) {
  const command = typeof params.command === "string" ? params.command : "";
  const operationId = resolveOperationId(params);
  const workingDir = params.cwd || cwd || workspaceRoot || process.cwd();

  const child = spawn("/bin/bash", ["-lc", command], {
    cwd: workingDir,
    env: buildEnv(),
    detached: true,
    stdio: "ignore",
  });

  child.on("error", (error) => {
    if (typeof log === "function") {
      log(`[capyDevice] detached spawn failed for ${operationId}: ${error?.message || error}`);
    }
  });

  const pid = child.pid ?? null;
  detachedOperations.set(operationId, {
    pid,
    command,
    startedAt: Date.now(),
    child,
  });
  child.unref();

  return { kind: "detached", operationId, pid };
}

function handleDetachedKill(params) {
  const entry = detachedOperations.get(params.operationId);
  if (!entry || !entry.pid) return { kind: "detached_kill", ok: false };
  const ok = killPid(entry.pid, "SIGTERM");
  return { kind: "detached_kill", ok };
}

function handleDetachedProbe(params) {
  const entry = detachedOperations.get(params.operationId);
  return { kind: "detached_probe", running: entry ? probePid(entry.pid) : false };
}

function handleOperationKill(params) {
  const operationId = params.operationId;
  const bashEntry = operations.get(operationId);
  if (bashEntry && bashEntry.running) {
    const ok = killProcessTree(bashEntry.child, "SIGKILL");
    return { kind: "operation_kill", ok };
  }
  const detachedEntry = detachedOperations.get(operationId);
  if (detachedEntry && detachedEntry.pid) {
    if (!probePid(detachedEntry.pid)) {
      return { kind: "operation_kill", ok: false };
    }
    return { kind: "operation_kill", ok: killPid(detachedEntry.pid, "SIGTERM") };
  }
  return { kind: "operation_kill", ok: false };
}

function handleEnvScope(params) {
  const scope = typeof params.scope === "string" ? params.scope : "default";
  const values = params.values && typeof params.values === "object" ? params.values : {};
  envScopes.set(scope, values);
  return { kind: "env_scope", count: Object.keys(values).length };
}

export async function runProcessHandler({ handler, params = {}, cwd, workspaceRoot, log = null } = {}) {
  const safeParams = params && typeof params === "object" ? params : {};

  switch (handler) {
    case "bash":
      return runBash({ params: safeParams, cwd, workspaceRoot, log });
    case "bash_output":
      return handleBashOutput(safeParams);
    case "bash_tail":
      return handleBashTail(safeParams);
    case "detached":
      return handleDetached({ params: safeParams, cwd, workspaceRoot, log });
    case "detached_kill":
      return handleDetachedKill(safeParams);
    case "detached_probe":
      return handleDetachedProbe(safeParams);
    case "operation_kill":
      return handleOperationKill(safeParams);
    case "ports":
      return { kind: "ports", ports: [] };
    case "terminal_token":
    case "terminal_token_v2":
      return { kind: "error", message: "terminal is not available on headless device" };
    case "terminal_sessions":
      return { kind: "terminal_sessions", sessions: [] };
    case "env_scope":
      return handleEnvScope(safeParams);
    case "memory_save":
    case "memory_save_v2":
      return { kind: "error", message: "memory is not available on headless device" };
    default:
      return null;
  }
}

export function resetProcessState() {
  for (const entry of operations.values()) {
    if (entry?.running && entry.child) killProcessTree(entry.child, "SIGKILL");
  }
  for (const entry of detachedOperations.values()) {
    if (entry?.pid && probePid(entry.pid)) killPid(entry.pid, "SIGTERM");
  }
  operations.clear();
  detachedOperations.clear();
  envScopes.clear();
}
