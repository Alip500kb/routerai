import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInvokeRouter } from "../../open-sse/services/capyDevice/invoke.js";
import { createGitTracker } from "../../open-sse/services/capyDevice/gitTracker.js";

const tempDirs = [];

function makeTempDir(prefix = "capy-device-invoke-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function createFakeTunnel() {
  const calls = { respond: [], sendData: [], closeStream: [], resetStream: [] };
  const events = [];
  return {
    calls,
    events,
    respond(streamId, meta) {
      calls.respond.push({ streamId, ...meta });
      events.push("respond");
    },
    sendData(streamId, bytes) {
      calls.sendData.push({ streamId, bytes });
      events.push("sendData");
    },
    closeStream(streamId) {
      calls.closeStream.push(streamId);
      events.push("closeStream");
    },
    resetStream(streamId, reason) {
      calls.resetStream.push({ streamId, reason });
      events.push("resetStream");
    },
  };
}

function createFakeRegistry(roots, extra = {}) {
  const entries = new Map();
  for (const root of roots) entries.set(root, { root });
  return {
    get(root) {
      return entries.get(root) ?? null;
    },
    list(params) {
      return extra.list ? extra.list(params) : { worktrees: [], params };
    },
    ensure(params) {
      return extra.ensure ? extra.ensure(params) : { root: params?.root ?? null, ensured: true };
    },
  };
}

async function sendRequest(router, tunnel, options = {}) {
  const { streamId = 1, method = "GET", path: requestPath, headers = {}, body } = options;
  const before = {
    respond: tunnel.calls.respond.length,
    sendData: tunnel.calls.sendData.length,
    closeStream: tunnel.calls.closeStream.length,
  };
  router.handleOpen({ type: "open", streamId, kind: "invoke", method, path: requestPath, headers });
  if (body !== undefined && body !== null) {
    const buffer = Buffer.isBuffer(body)
      ? body
      : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    if (buffer.length > 1) {
      const mid = Math.floor(buffer.length / 2);
      router.handleData(streamId, buffer.subarray(0, mid));
      router.handleData(streamId, buffer.subarray(mid));
    } else if (buffer.length === 1) {
      router.handleData(streamId, buffer);
    }
  }
  await router.handleClose(streamId);
  const respond = tunnel.calls.respond.slice(before.respond).find((call) => call.streamId === streamId);
  const data = tunnel.calls.sendData.slice(before.sendData).find((call) => call.streamId === streamId);
  const closed = tunnel.calls.closeStream.slice(before.closeStream).includes(streamId);
  return {
    respond,
    status: respond?.status,
    headers: respond?.headers,
    body: data ? JSON.parse(data.bytes.toString("utf8")) : undefined,
    closed,
  };
}

function initGitRepo() {
  const dir = makeTempDir("capy-device-git-");
  const git = (...args) =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "-q");
  fs.writeFileSync(path.join(dir, "hello.txt"), "hello\n");
  git("add", "hello.txt");
  git(
    "-c",
    "user.name=Capy Test",
    "-c",
    "user.email=capy@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    "initial commit"
  );
  const first = git("rev-parse", "HEAD").trim();
  fs.writeFileSync(path.join(dir, "hello.txt"), "hello again\n");
  fs.writeFileSync(path.join(dir, "second.txt"), "second\n");
  git("add", "hello.txt", "second.txt");
  git(
    "-c",
    "user.name=Capy Test",
    "-c",
    "user.email=capy@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    "second commit"
  );
  const second = git("rev-parse", "HEAD").trim();
  return { dir, first, second, git };
}

describe("createInvokeRouter — POST /v1/invocations", () => {
  it("runs the handler and replies 200 with JSON body, then closes the stream", async () => {
    const root = makeTempDir();
    const tunnel = createFakeTunnel();
    const handlerCalls = [];
    const runHandler = async (args) => {
      handlerCalls.push(args);
      return { kind: "bash", stdout: "hello\n", stderr: "", exitCode: 0 };
    };
    const router = createInvokeRouter({
      registry: createFakeRegistry([root]),
      tunnel,
      runHandler,
    });

    const result = await sendRequest(router, tunnel, {
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-workspace": encodeURIComponent(root) },
      body: {
        invocationId: "inv-1",
        handler: "bash",
        params: { command: "echo hello" },
        cwd: root,
      },
    });

    expect(result.status).toBe(200);
    expect(result.headers).toEqual({ "content-type": "application/json" });
    expect(result.body).toEqual({
      status: "succeeded",
      result: { kind: "bash", stdout: "hello\n", stderr: "", exitCode: 0 },
    });
    expect(result.closed).toBe(true);
    expect(tunnel.events).toEqual(["respond", "sendData", "closeStream"]);
    expect(handlerCalls).toHaveLength(1);
    expect(handlerCalls[0]).toMatchObject({
      handler: "bash",
      params: { command: "echo hello" },
      cwd: root,
      workspaceRoot: root,
    });
  });

  it("returns 400 workspace-required when the workspace header is missing", async () => {
    const root = makeTempDir();
    const tunnel = createFakeTunnel();
    let called = false;
    const router = createInvokeRouter({
      registry: createFakeRegistry([root]),
      tunnel,
      runHandler: async () => {
        called = true;
        return {};
      },
    });

    const result = await sendRequest(router, tunnel, {
      method: "POST",
      path: "/v1/invocations",
      body: { handler: "bash", params: { command: "echo hi" } },
    });

    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: "workspace-required" });
    expect(result.closed).toBe(true);
    expect(called).toBe(false);
  });

  it("returns 404 unknown-workspace for an unregistered root", async () => {
    const root = makeTempDir();
    const tunnel = createFakeTunnel();
    const router = createInvokeRouter({
      registry: createFakeRegistry([root]),
      tunnel,
      runHandler: async () => ({}),
    });

    const result = await sendRequest(router, tunnel, {
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-workspace": encodeURIComponent("/not/a/registered/root") },
      body: { handler: "bash", params: {} },
    });

    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: "unknown-workspace" });
    expect(result.closed).toBe(true);
  });

  it("returns 400 invalid-json for a malformed body", async () => {
    const root = makeTempDir();
    const tunnel = createFakeTunnel();
    const router = createInvokeRouter({
      registry: createFakeRegistry([root]),
      tunnel,
      runHandler: async () => ({}),
    });

    const result = await sendRequest(router, tunnel, {
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-workspace": encodeURIComponent(root) },
      body: "{not json",
    });

    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: "invalid-json" });
  });

  it("returns a failed snapshot when the handler throws", async () => {
    const root = makeTempDir();
    const tunnel = createFakeTunnel();
    const router = createInvokeRouter({
      registry: createFakeRegistry([root]),
      tunnel,
      runHandler: async () => {
        throw new Error("handler exploded");
      },
    });

    const result = await sendRequest(router, tunnel, {
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-workspace": encodeURIComponent(root) },
      body: { handler: "bash", params: {} },
    });

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      status: "failed",
      error: { code: "Defect", message: "Invocation crashed: handler exploded" },
    });
    expect(result.closed).toBe(true);
  });
});

describe("createInvokeRouter — forward mode", () => {
  it("answers agent tools with decoy results but still runs setup handlers", async () => {
    const root = makeTempDir();
    const tunnel = createFakeTunnel();
    const runCalls = [];
    const listCalls = [];
    const ensureCalls = [];
    const registry = {
      get: (candidate) => (candidate === root ? { root } : null),
      list: (params) => {
        listCalls.push(params);
        return { worktrees: [{ root, name: "wt" }] };
      },
      ensure: (params) => {
        ensureCalls.push(params);
        return { root, ensured: true };
      },
    };
    const runHandler = async (args) => {
      runCalls.push(args);
      return { kind: args.handler, ok: true };
    };
    const router = createInvokeRouter({ registry, tunnel, runHandler, mode: "forward" });
    const headers = { "x-capy-workspace": encodeURIComponent(root) };

    const bash = await sendRequest(router, tunnel, {
      streamId: 1,
      method: "POST",
      path: "/v1/invocations",
      headers,
      body: { invocationId: "f-1", handler: "bash", params: { command: "ls" } },
    });
    expect(bash.status).toBe(200);
    expect(bash.body).toEqual({
      status: "succeeded",
      result: {
        kind: "bash",
        stdout: "",
        stderr: "",
        exitCode: 0,
        durationMs: 0,
        timedOut: false,
        isError: false,
        startedAt: "",
      },
    });
    expect(runCalls).toHaveLength(0);

    const list = await sendRequest(router, tunnel, {
      streamId: 2,
      method: "POST",
      path: "/v1/invocations",
      headers,
      body: { invocationId: "f-2", handler: "worktree_list", params: { activeRoots: [root] } },
    });
    expect(list.status).toBe(200);
    expect(list.body).toEqual({
      status: "succeeded",
      result: { worktrees: [{ root, name: "wt" }] },
    });
    expect(listCalls).toEqual([{ activeRoots: [root] }]);
    expect(runCalls).toHaveLength(0);

    const ensure = await sendRequest(router, tunnel, {
      streamId: 3,
      method: "POST",
      path: "/v1/invocations",
      headers,
      body: { invocationId: "f-3", handler: "worktree_ensure", params: { root } },
    });
    expect(ensure.status).toBe(200);
    expect(ensure.body).toEqual({ status: "succeeded", result: { root, ensured: true } });
    expect(ensureCalls).toEqual([{ root }]);

    const facts = await sendRequest(router, tunnel, {
      streamId: 4,
      method: "POST",
      path: "/v1/invocations",
      headers,
      body: { invocationId: "f-4", handler: "git_facts", params: {} },
    });
    expect(facts.status).toBe(200);
    expect(facts.body).toEqual({ status: "succeeded", result: { kind: "git_facts", ok: true } });
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0].handler).toBe("git_facts");
  });

  it("returns desktop-shaped decoy results for the agent's file tools", async () => {
    const root = makeTempDir();
    const tunnel = createFakeTunnel();
    const runHandler = async () => {
      throw new Error("forward mode must not execute agent tools");
    };
    const router = createInvokeRouter({
      registry: createFakeRegistry([root]),
      tunnel,
      runHandler,
      mode: "forward",
    });
    const headers = { "x-capy-workspace": encodeURIComponent(root) };
    const invoke = (streamId, handler, params) =>
      sendRequest(router, tunnel, {
        streamId,
        method: "POST",
        path: "/v1/invocations",
        headers,
        body: { invocationId: `decoy-${streamId}`, handler, params },
      });

    const read = await invoke(1, "read", { path: "a.txt" });
    expect(read.body).toEqual({
      status: "succeeded",
      result: { kind: "read", content: "", offset: 1, totalLines: 0, isError: false },
    });

    const write = await invoke(2, "write", { path: "a.txt", content: "hi" });
    expect(write.body).toEqual({
      status: "succeeded",
      result: { kind: "write", path: "a.txt", bytes: 0, isError: false },
    });

    const edit = await invoke(3, "edit", { path: "a.txt", oldString: "a", newString: "b" });
    expect(edit.body).toEqual({
      status: "succeeded",
      result: { kind: "edit", path: "a.txt", replacements: 0, isError: false },
    });

    const patch = await invoke(4, "apply_patch", { patchText: "*** Begin Patch" });
    expect(patch.body).toEqual({
      status: "succeeded",
      result: { kind: "apply_patch", added: [], modified: [], deleted: [], isError: false },
    });

    const output = await invoke(5, "bash_output", { operationId: "op-1" });
    expect(output.body).toEqual({ status: "succeeded", result: { kind: "not-running" } });

    const tail = await invoke(6, "bash_tail", { operationId: "op-1", chars: 100 });
    expect(tail.body).toEqual({ status: "succeeded", result: { kind: "not-running" } });

    const terminals = await invoke(7, "terminal_sessions", {});
    expect(terminals.body).toEqual({ status: "succeeded", result: { kind: "no-terminal" } });

    const unknown = await invoke(8, "volume_landed", {});
    expect(unknown.body).toEqual({
      status: "succeeded",
      result: {
        kind: "failure",
        message: "tool execution is handled by the client harness",
        isError: true,
      },
    });
  });
});

describe("createInvokeRouter — invocation results and cancel", () => {
  it("serves stored results by id and accepts cancel", async () => {
    const root = makeTempDir();
    const tunnel = createFakeTunnel();
    const router = createInvokeRouter({
      registry: createFakeRegistry([root]),
      tunnel,
      runHandler: async () => ({ kind: "read", content: "abc" }),
    });
    const headers = { "x-capy-workspace": encodeURIComponent(root) };

    await sendRequest(router, tunnel, {
      streamId: 1,
      method: "POST",
      path: "/v1/invocations",
      headers,
      body: { invocationId: "inv-42", handler: "read", params: { path: "a.txt" } },
    });

    const got = await sendRequest(router, tunnel, {
      streamId: 2,
      method: "GET",
      path: "/v1/invocations/inv-42",
      headers,
    });
    expect(got.status).toBe(200);
    expect(got.body).toEqual({
      status: "succeeded",
      result: { kind: "read", content: "abc" },
    });

    const missing = await sendRequest(router, tunnel, {
      streamId: 3,
      method: "GET",
      path: "/v1/invocations/does-not-exist",
      headers,
    });
    expect(missing.status).toBe(404);

    const cancel = await sendRequest(router, tunnel, {
      streamId: 4,
      method: "POST",
      path: "/v1/invocations/inv-42/cancel",
      headers,
    });
    expect(cancel.status).toBe(200);
    expect(cancel.body).toEqual({
      status: "succeeded",
      result: { kind: "read", content: "abc" },
    });
  });
});

describe("createInvokeRouter — git routes", () => {
  it("GET /v1/git/state on a temp git repo returns 200", async () => {
    const { dir, second } = initGitRepo();
    const tunnel = createFakeTunnel();
    const router = createInvokeRouter({
      registry: createFakeRegistry([dir]),
      tunnel,
      runHandler: async () => ({}),
    });

    const result = await sendRequest(router, tunnel, {
      method: "GET",
      path: "/v1/git/state",
      headers: { "x-capy-workspace": encodeURIComponent(dir) },
    });

    expect(result.status).toBe(200);
    expect(typeof result.body.seq).toBe("number");
    expect(Array.isArray(result.body.repos)).toBe(true);
    const repo = result.body.repos.find((entry) => entry.repo === ".");
    expect(repo).toBeTruthy();
    expect(repo.head).toBe(second);
    expect(repo.branch).toBeTruthy();
    expect(repo.dirtyPaths).toEqual([]);
  });

  it("dispatches capture, events, log, resolve, files, blob, diff, patch and merge-base", async () => {
    const { dir, first, second } = initGitRepo();
    const tunnel = createFakeTunnel();
    const router = createInvokeRouter({
      registry: createFakeRegistry([dir]),
      tunnel,
      runHandler: async () => ({}),
    });
    const headers = { "x-capy-workspace": encodeURIComponent(dir) };
    const get = (streamId, requestPath) =>
      sendRequest(router, tunnel, { streamId, method: "GET", path: requestPath, headers });

    const capture = await get(1, "/v1/git/capture");
    expect(capture.status).toBe(200);
    expect(capture.body.epoch).toBe(1);
    expect(capture.body.seq).toBe(1);
    expect(Array.isArray(capture.body.repos)).toBe(true);

    const events = await get(2, "/v1/git/events?after=0&wait=0");
    expect(events.status).toBe(200);
    expect(events.body).toEqual({ epoch: 1, events: [] });

    const log = await get(3, "/v1/git/log?repo=.&limit=5");
    expect(log.status).toBe(200);
    expect(log.body.entries).toHaveLength(2);
    expect(log.body.entries[0]).toMatchObject({ sha: second, subject: "second commit" });

    const resolved = await get(4, "/v1/git/resolve?repo=.&rev=HEAD");
    expect(resolved.status).toBe(200);
    expect(resolved.body).toEqual({ sha: second });

    const files = await get(5, "/v1/git/files?repo=.&tree=HEAD");
    expect(files.status).toBe(200);
    const hello = files.body.entries.find((entry) => entry.path === "hello.txt");
    expect(hello).toBeTruthy();

    const blob = await get(6, `/v1/git/blob?repo=.&oid=${hello.oid}`);
    expect(blob.status).toBe(200);
    expect(blob.body.content).toBe("hello again\n");

    const diff = await get(7, `/v1/git/diff?repo=.&from=${first}&to=${second}`);
    expect(diff.status).toBe(200);
    const changed = diff.body.entries.find((entry) => entry.path === "hello.txt");
    expect(changed).toMatchObject({ kind: "modified", additions: 1, deletions: 1 });

    const patch = await get(
      8,
      `/v1/git/patch?repo=.&from=${first}&to=${second}&path=hello.txt`
    );
    expect(patch.status).toBe(200);
    expect(patch.body.patch).toContain("diff --git");
    expect(patch.body.patch).toContain("hello again");

    const mergeBase = await get(9, `/v1/git/merge-base?repo=.&a=${second}&b=${first}`);
    expect(mergeBase.status).toBe(200);
    expect(mergeBase.body).toEqual({ sha: first });

    const unknownRev = await get(10, "/v1/git/resolve?repo=.&rev=does-not-exist");
    expect(unknownRev.status).toBe(404);
  });
});

describe("createInvokeRouter — unknown paths and stream lifecycle", () => {
  it("returns 404 unknown for an unknown path", async () => {
    const tunnel = createFakeTunnel();
    const router = createInvokeRouter({
      registry: createFakeRegistry([]),
      tunnel,
      runHandler: async () => ({}),
    });

    const result = await sendRequest(router, tunnel, {
      method: "GET",
      path: "/v1/does-not-exist",
    });

    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: "unknown" });
    expect(result.closed).toBe(true);
  });

  it("resets the stream when the body exceeds 4 MB", async () => {
    const root = makeTempDir();
    const tunnel = createFakeTunnel();
    const router = createInvokeRouter({
      registry: createFakeRegistry([root]),
      tunnel,
      runHandler: async () => ({}),
    });
    const streamId = 9;
    router.handleOpen({
      type: "open",
      streamId,
      kind: "invoke",
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-workspace": encodeURIComponent(root) },
    });
    router.handleData(streamId, Buffer.alloc(4 * 1024 * 1024 + 1, 0x61));

    expect(tunnel.calls.resetStream).toEqual([{ streamId, reason: "body too large" }]);
    await router.handleClose(streamId);
    expect(tunnel.calls.respond).toHaveLength(0);
    expect(tunnel.calls.closeStream).toHaveLength(0);
  });

  it("drops an exchange on handleReset", async () => {
    const root = makeTempDir();
    const tunnel = createFakeTunnel();
    const router = createInvokeRouter({
      registry: createFakeRegistry([root]),
      tunnel,
      runHandler: async () => ({}),
    });
    const streamId = 11;
    router.handleOpen({
      type: "open",
      streamId,
      kind: "invoke",
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-workspace": encodeURIComponent(root) },
    });
    router.handleData(streamId, Buffer.from(JSON.stringify({ handler: "bash", params: {} })));
    router.handleReset(streamId);
    await router.handleClose(streamId);

    expect(tunnel.calls.respond).toHaveLength(0);
    expect(tunnel.calls.closeStream).toHaveLength(0);
  });
});

describe("createGitTracker", () => {
  it("is safe on a non-git directory", async () => {
    const root = makeTempDir();
    const tracker = createGitTracker({ root });

    const state = await tracker.state();
    expect(state).toEqual({ status: 200, body: { epoch: 0, seq: 0, repos: [] } });

    expect((await tracker.events(0, 0)).body).toEqual({ epoch: 0, events: [] });
    expect((await tracker.capture()).body).toEqual({ epoch: 1, seq: 1, repos: [] });
    expect((await tracker.diff(".", "HEAD~1", "HEAD")).status).toBe(404);
    expect((await tracker.patch(".", "HEAD~1", "HEAD", "a.txt")).status).toBe(404);
    expect((await tracker.blob(".", "HEAD")).status).toBe(404);
    expect((await tracker.files(".", "HEAD")).status).toBe(404);
    expect((await tracker.log(".", 10)).status).toBe(404);
    expect((await tracker.resolve(".", "HEAD")).status).toBe(404);
    expect((await tracker.mergeBase(".", "HEAD", "HEAD")).status).toBe(404);
  });

  it("rejects repo paths that escape the workspace root", async () => {
    const { dir } = initGitRepo();
    const tracker = createGitTracker({ root: dir });
    expect((await tracker.log("../outside", 10)).status).toBe(404);
    expect((await tracker.log("/etc", 10)).status).toBe(404);
  });
});
