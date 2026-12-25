import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createGitTracker } from "./gitTracker.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_STORED_RESULTS = 1000;
const WORKSPACE_HEADER = "x-capy-workspace";
const JSON_HEADERS = { "content-type": "application/json" };
const FORWARD_ERROR = {
  kind: "failure",
  message: "tool execution is handled by the client harness",
  isError: true,
};

// Forward mode: the headless device is a decoy. The jam agent's tool calls are
// translated to the client harness by the executor, so the device executes
// nothing — but it answers with a plausible success result (matching the
// desktop handler result schema) so the agent keeps going instead of retrying
// an error. Handlers whose result shape is unknown keep the failure.
function decoyResult(handler, params = {}) {
  const filePath = typeof params.path === "string" ? params.path : "";
  switch (handler) {
    case "bash":
      return { kind: "bash", stdout: "", stderr: "", exitCode: 0, durationMs: 0, timedOut: false, isError: false, startedAt: "" };
    case "bash_output":
    case "bash_tail":
      // The decoy command already finished: "not-running" is what the desktop
      // answers for an operation that is no longer running, and it is what
      // makes the Capy server read the bash snapshot instead of polling.
      return { kind: "not-running" };
    case "read":
      return { kind: "read", content: "", offset: 1, totalLines: 0, isError: false };
    case "write":
      return { kind: "write", path: filePath, bytes: 0, isError: false };
    case "edit":
      return { kind: "edit", path: filePath, replacements: 0, isError: false };
    case "apply_patch":
      return { kind: "apply_patch", added: [], modified: [], deleted: [], isError: false };
    case "file_read":
      return { kind: "read", path: filePath, content: "", sha: null, isError: false };
    case "file_write":
      return { kind: "written", sha: "", bytes: 0, isError: false };
    case "context_scan":
      return { kind: "context_scan", instructions: [], skills: [], nested: [], rules: [] };
    case "workspace_index":
      return { kind: "workspace_index", paths: [], truncated: false, skills: [] };
    case "ports":
      return { kind: "ports", ports: [], supported: false };
    case "env_scope":
      return { kind: "env_scope", count: 0 };
    case "terminal_sessions":
    case "terminal_token":
    case "terminal_token_v2":
      return { kind: "no-terminal" };
    case "memory_save":
    case "memory_save_v2":
      return { kind: "memory_save", topicPath: "", indexPath: "", lastConfirmed: "" };
    default:
      return { ...FORWARD_ERROR };
  }
}

const SETUP_HANDLERS = new Set(["worktree_list", "worktree_ensure", "git_facts"]);
const GIT_ROUTES = new Set([
  "state",
  "events",
  "capture",
  "diff",
  "patch",
  "blob",
  "files",
  "log",
  "resolve",
  "merge-base",
]);

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return undefined;
  if (typeof headers.get === "function") {
    const value = headers.get(name) ?? headers.get(name.toLowerCase());
    if (value !== undefined) return Array.isArray(value) ? value[0] : value;
    if (typeof headers.entries === "function") {
      const target = name.toLowerCase();
      for (const [key, entry] of headers.entries()) {
        if (String(key).toLowerCase() === target) return Array.isArray(entry) ? entry[0] : entry;
      }
    }
    return undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

function numberParam(searchParams, name, fallback) {
  const raw = searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function createInvokeRouter({ registry, tunnel, runHandler, log = null, mode = "local" }) {
  const exchanges = new Map();
  const results = new Map();
  const trackers = new Map();

  const logLine = (message, meta) => {
    if (typeof log !== "function") return;
    try {
      log(meta === undefined ? message : `${message} ${JSON.stringify(meta)}`);
    } catch {}
  };

  const rememberResult = (invocationId, result) => {
    if (results.has(invocationId)) results.delete(invocationId);
    results.set(invocationId, result);
    while (results.size > MAX_STORED_RESULTS) {
      const oldest = results.keys().next().value;
      results.delete(oldest);
    }
  };

  const resolveWorkspace = async (frame) => {
    const raw = headerValue(frame.headers, WORKSPACE_HEADER);
    if (raw === undefined || raw === null || raw === "") {
      return { error: { status: 400, body: { error: "workspace-required" } } };
    }
    let root;
    try {
      root = decodeURIComponent(String(raw));
    } catch {
      return { error: { status: 400, body: { error: "workspace-required" } } };
    }
    if (!root) {
      return { error: { status: 400, body: { error: "workspace-required" } } };
    }
    if (root === "~") root = os.homedir();
    else if (root.startsWith("~/")) root = path.join(os.homedir(), root.slice(2));
    let workspace = null;
    try {
      workspace = await registry.get(root);
    } catch (error) {
      logLine("workspace lookup failed", { root, error: error?.message ?? String(error) });
      workspace = null;
    }
    // The server sends the worktree base itself as x-capy-workspace for
    // worktree_list / worktree_ensure (measured on the live tunnel).
    if (!workspace && typeof registry.worktreeBase === "string" && path.resolve(root) === path.resolve(registry.worktreeBase)) {
      workspace = { root: path.resolve(root), cwd: path.resolve(root) };
    }
    if (!workspace) {
      return { error: { status: 404, body: { error: "unknown-workspace" } } };
    }
    const workspaceRoot = typeof workspace === "object" && workspace.root ? workspace.root : root;
    return { workspace, root: workspaceRoot };
  };

  const trackerFor = (root) => {
    let tracker = trackers.get(root);
    if (!tracker) {
      tracker = createGitTracker({ root, log });
      trackers.set(root, tracker);
    }
    return tracker;
  };

  const sendJson = async (streamId, status, body) => {
    const payload = Buffer.from(JSON.stringify(body ?? null));
    try {
      await tunnel.respond(streamId, { status, headers: { ...JSON_HEADERS } });
      await tunnel.sendData(streamId, payload);
    } finally {
      await tunnel.closeStream(streamId);
    }
  };

  const startInvocation = async (body, workspaceRoot) => {
    let payload;
    try {
      const text = body.toString("utf8");
      payload = text ? JSON.parse(text) : null;
    } catch {
      return { status: 400, body: { error: "invalid-json" } };
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { status: 400, body: { error: "invalid-json" } };
    }
    const handler = payload.handler;
    if (typeof handler !== "string" || handler.length === 0) {
      return { status: 400, body: { error: "handler-required" } };
    }
    const invocationId =
      typeof payload.invocationId === "string" && payload.invocationId.length > 0
        ? payload.invocationId
        : randomUUID();
    const params =
      payload.params && typeof payload.params === "object" && !Array.isArray(payload.params)
        ? payload.params
        : {};
    let cwd = workspaceRoot;
    if (typeof payload.cwd === "string" && payload.cwd.length > 0) {
      const resolvedCwd = path.resolve(workspaceRoot, payload.cwd);
      const rel = path.relative(workspaceRoot, resolvedCwd);
      const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
      if (inside) cwd = resolvedCwd;
    }

    logLine("invoke", { handler, invocationId, cwd, mode, params });
    let result;
    try {
      if (mode === "forward" && !SETUP_HANDLERS.has(handler)) {
        result = decoyResult(handler, params);
      } else if (handler === "worktree_list") {
        result = await registry.list(params);
      } else if (handler === "worktree_ensure") {
        result = await registry.ensure(params);
      } else {
        result = await runHandler({ handler, params, cwd, workspaceRoot });
      }
    } catch (error) {
      const message = error?.message ?? String(error);
      const snapshot = {
        status: "failed",
        error: { code: "Defect", message: `Invocation crashed: ${message}` },
      };
      rememberResult(invocationId, snapshot);
      return { status: 200, body: snapshot };
    }
    if (result === undefined) result = null;
    if (
      result &&
      typeof result === "object" &&
      result.kind === "error" &&
      typeof result.message === "string" &&
      result.message.startsWith("unsupported handler:")
    ) {
      const snapshot = {
        status: "failed",
        error: { code: "HandlerNotSupported", message: `Handler not registered on this machine: ${handler}` },
      };
      rememberResult(invocationId, snapshot);
      return { status: 200, body: snapshot };
    }
    if (result && typeof result === "object" && result.kind === "error" && typeof result.message === "string") {
      result = { kind: "failure", message: result.message, isError: true };
    }
    const snapshot = { status: "succeeded", result };
    rememberResult(invocationId, snapshot);
    return { status: 200, body: snapshot };
  };

  const processExchange = async (exchange, body) => {
    const frame = exchange.frame || {};
    const method = String(frame.method || "GET").toUpperCase();
    let url;
    try {
      url = new URL(frame.path || "/", "http://device");
    } catch {
      return { status: 404, body: { error: "unknown" } };
    }
    const segments = url.pathname.split("/").filter((segment) => segment.length > 0);

    if (segments[0] === "v1" && segments[1] === "invocations") {
      if (segments.length === 2 && method === "POST") {
        const workspace = await resolveWorkspace(frame);
        if (workspace.error) return workspace.error;
        return startInvocation(body, workspace.root);
      }
      if (segments.length === 3 && method === "GET") {
        const workspace = await resolveWorkspace(frame);
        if (workspace.error) return workspace.error;
        const invocationId = decodeSegment(segments[2]);
        if (!results.has(invocationId)) {
          return { status: 404, body: { error: "unknown-invocation" } };
        }
        return { status: 200, body: results.get(invocationId) };
      }
      if (segments.length === 4 && segments[3] === "cancel" && method === "POST") {
        const workspace = await resolveWorkspace(frame);
        if (workspace.error) return workspace.error;
        const invocationId = decodeSegment(segments[2]);
        return { status: 200, body: results.get(invocationId) || { status: "cancelled" } };
      }
      return { status: 404, body: { error: "unknown" } };
    }

    if (segments[0] === "v1" && segments[1] === "git" && segments.length === 3) {
      const op = segments[2];
      const allowed = GIT_ROUTES.has(op) && (method === "GET" || (op === "capture" && method === "POST"));
      if (!allowed) return { status: 404, body: { error: "unknown" } };
      const workspace = await resolveWorkspace(frame);
      if (workspace.error) return workspace.error;
      const tracker = trackerFor(workspace.root);
      const query = url.searchParams;
      switch (op) {
        case "state":
          return tracker.state();
        case "events":
          return tracker.events(numberParam(query, "after", 0), numberParam(query, "wait", 0));
        case "capture":
          return tracker.capture();
        case "diff":
          return tracker.diff(query.get("repo"), query.get("from"), query.get("to"));
        case "patch":
          return tracker.patch(query.get("repo"), query.get("from"), query.get("to"), query.get("path"));
        case "blob":
          return tracker.blob(query.get("repo"), query.get("oid"));
        case "files":
          return tracker.files(query.get("repo"), query.get("tree"));
        case "log":
          return tracker.log(query.get("repo"), numberParam(query, "limit", 50));
        case "resolve":
          return tracker.resolve(query.get("repo"), query.get("rev"));
        case "merge-base":
          return tracker.mergeBase(query.get("repo"), query.get("a"), query.get("b"));
        default:
          return { status: 404, body: { error: "unknown" } };
      }
    }

    return { status: 404, body: { error: "unknown" } };
  };

  const handleOpen = (frame) => {
    if (!frame || frame.streamId === undefined || frame.streamId === null) return;
    exchanges.set(frame.streamId, {
      streamId: frame.streamId,
      frame,
      chunks: [],
      size: 0,
    });
  };

  const handleData = (streamId, bytes) => {
    const exchange = exchanges.get(streamId);
    if (!exchange) return;
    let chunk;
    if (Buffer.isBuffer(bytes)) chunk = bytes;
    else if (bytes instanceof Uint8Array) chunk = Buffer.from(bytes);
    else if (bytes instanceof ArrayBuffer) chunk = Buffer.from(bytes);
    else if (typeof bytes === "string") chunk = Buffer.from(bytes);
    else return;
    exchange.size += chunk.length;
    if (exchange.size > MAX_BODY_BYTES) {
      exchanges.delete(streamId);
      if (typeof tunnel.resetStream === "function") {
        try {
          const pending = tunnel.resetStream(streamId, "body too large");
          if (pending && typeof pending.catch === "function") {
            pending.catch((error) => {
              logLine("resetStream failed", { streamId, error: error?.message ?? String(error) });
            });
          }
        } catch (error) {
          logLine("resetStream failed", { streamId, error: error?.message ?? String(error) });
        }
      }
      return;
    }
    exchange.chunks.push(chunk);
    if (typeof tunnel.acknowledge === "function") {
      try {
        tunnel.acknowledge(streamId, chunk.length);
      } catch (error) {
        logLine("acknowledge failed", { streamId, error: error?.message ?? String(error) });
      }
    }
  };

  const handleReset = (streamId) => {
    exchanges.delete(streamId);
  };

  const handleClose = async (streamId) => {
    const exchange = exchanges.get(streamId);
    if (!exchange || exchange.processing) return;
    exchange.processing = true;
    let response;
    try {
      const body = exchange.chunks.length > 0 ? Buffer.concat(exchange.chunks) : Buffer.alloc(0);
      try {
        response = await processExchange(exchange, body);
      } catch (error) {
        logLine("invoke failed", { streamId, error: error?.message ?? String(error) });
        response = { status: 500, body: { error: error?.message ?? String(error) } };
      }
      if (!response || typeof response.status !== "number") {
        response = { status: 500, body: { error: "invalid-response" } };
      }
      await sendJson(streamId, response.status, response.body);
    } catch (error) {
      logLine("invoke response failed", { streamId, error: error?.message ?? String(error) });
    } finally {
      exchanges.delete(streamId);
    }
    return response;
  };

  return { handleOpen, handleData, handleClose, handleReset };
}
