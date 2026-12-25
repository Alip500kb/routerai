import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { runFileHandler } from "../../open-sse/services/capyDevice/handlers-files.js";

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

describe("capyDevice file handlers", () => {
  let workspaceRoot;
  let cwd;

  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "capy-files-test-"));
    cwd = workspaceRoot;
  });

  afterEach(async () => {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  });

  const run = (handler, params = {}, overrides = {}) =>
    runFileHandler({ handler, params, cwd, workspaceRoot, ...overrides });

  describe("read", () => {
    it("reads a full file with sha256 and totalLines", async () => {
      const content = "alpha\nbeta\ngamma\ndelta\nepsilon";
      await fs.writeFile(path.join(workspaceRoot, "sample.txt"), content, "utf8");

      const result = await run("read", { path: "sample.txt" });

      expect(result).toEqual({
        kind: "read",
        content,
        offset: 1,
        totalLines: 5,
        sha256: sha256(content),
        isError: false,
      });
    });

    it("honours 1-based offset and limit", async () => {
      const content = "alpha\nbeta\ngamma\ndelta\nepsilon";
      await fs.writeFile(path.join(workspaceRoot, "sample.txt"), content, "utf8");

      const result = await run("read", { path: "sample.txt", offset: 2, limit: 2 });

      expect(result.content).toBe("beta\ngamma");
      expect(result.offset).toBe(2);
      expect(result.totalLines).toBe(5);
      expect(result.sha256).toBe(sha256(content));
      expect(result.isError).toBe(false);
    });

    it("truncates content when maxChars is exceeded", async () => {
      const content = "alpha\nbeta\ngamma";
      await fs.writeFile(path.join(workspaceRoot, "sample.txt"), content, "utf8");

      const result = await run("read", { path: "sample.txt", maxChars: 5 });

      expect(result.content).toBe("alpha\n...[truncated]");
      expect(result.sha256).toBe(sha256(content));
    });

    it("resolves relative paths against cwd", async () => {
      await fs.mkdir(path.join(workspaceRoot, "sub"), { recursive: true });
      await fs.writeFile(path.join(workspaceRoot, "sub", "nested.txt"), "nested", "utf8");

      const result = await run("read", { path: "nested.txt" }, { cwd: path.join(workspaceRoot, "sub") });

      expect(result.content).toBe("nested");
      expect(result.isError).toBe(false);
    });

    it("allows absolute paths inside workspaceRoot", async () => {
      const abs = path.join(workspaceRoot, "abs.txt");
      await fs.writeFile(abs, "absolute", "utf8");

      const result = await run("read", { path: abs });

      expect(result.content).toBe("absolute");
      expect(result.isError).toBe(false);
    });

    it("returns ENOENT for a missing file", async () => {
      const result = await run("read", { path: "missing.txt" });

      expect(result).toEqual({ kind: "error", message: "ENOENT: missing.txt" });
    });
  });

  describe("write", () => {
    it("creates parent directories and reports bytes + sha256", async () => {
      const content = "hello world\n";

      const result = await run("write", { path: "nested/deep/file.txt", content });

      expect(result).toEqual({
        kind: "write",
        path: "nested/deep/file.txt",
        bytes: Buffer.byteLength(content),
        sha256: sha256(content),
        isError: false,
      });
      await expect(fs.readFile(path.join(workspaceRoot, "nested/deep/file.txt"), "utf8")).resolves.toBe(content);
    });
  });

  describe("edit", () => {
    it("replaces a unique occurrence", async () => {
      await fs.writeFile(path.join(workspaceRoot, "a.txt"), "hello world", "utf8");

      const result = await run("edit", { path: "a.txt", oldString: "world", newString: "there" });

      expect(result).toEqual({
        kind: "edit",
        path: "a.txt",
        replacements: 1,
        sha256: sha256("hello there"),
        isError: false,
      });
      await expect(fs.readFile(path.join(workspaceRoot, "a.txt"), "utf8")).resolves.toBe("hello there");
    });

    it("rejects multiple occurrences unless replaceAll is set", async () => {
      await fs.writeFile(path.join(workspaceRoot, "a.txt"), "foo foo foo", "utf8");

      const rejected = await run("edit", { path: "a.txt", oldString: "foo", newString: "bar" });

      expect(rejected).toEqual({
        kind: "error",
        message: "old_string is not unique in a.txt (3 occurrences)",
      });
      await expect(fs.readFile(path.join(workspaceRoot, "a.txt"), "utf8")).resolves.toBe("foo foo foo");

      const replaced = await run("edit", { path: "a.txt", oldString: "foo", newString: "bar", replaceAll: true });

      expect(replaced.kind).toBe("edit");
      expect(replaced.replacements).toBe(3);
      expect(replaced.sha256).toBe(sha256("bar bar bar"));
      expect(replaced.isError).toBe(false);
      await expect(fs.readFile(path.join(workspaceRoot, "a.txt"), "utf8")).resolves.toBe("bar bar bar");
    });

    it("reports old_string not found", async () => {
      await fs.writeFile(path.join(workspaceRoot, "a.txt"), "hello", "utf8");

      const result = await run("edit", { path: "a.txt", oldString: "nope", newString: "yes" });

      expect(result).toEqual({ kind: "error", message: "old_string not found in a.txt" });
    });

    it("reports identical old and new strings", async () => {
      await fs.writeFile(path.join(workspaceRoot, "a.txt"), "hello", "utf8");

      const result = await run("edit", { path: "a.txt", oldString: "same", newString: "same" });

      expect(result).toEqual({ kind: "error", message: "old_string and new_string are identical" });
    });

    it("reports ENOENT for a missing file", async () => {
      const result = await run("edit", { path: "missing.txt", oldString: "a", newString: "b" });

      expect(result).toEqual({ kind: "error", message: "ENOENT: missing.txt" });
    });
  });

  describe("apply_patch", () => {
    it("adds, updates, deletes, and moves files", async () => {
      await fs.writeFile(path.join(workspaceRoot, "update.txt"), "line1\nline2\nline3\n", "utf8");
      await fs.writeFile(path.join(workspaceRoot, "delete.txt"), "bye\n", "utf8");
      await fs.writeFile(path.join(workspaceRoot, "move-src.txt"), "move me\n", "utf8");
      const patch = [
        "*** Begin Patch",
        "*** Add File: added/new.txt",
        "+hello",
        "+world",
        "*** Update File: update.txt",
        "@@ line1",
        " line1",
        "-line2",
        "+LINE2",
        " line3",
        "*** Delete File: delete.txt",
        "*** Update File: move-src.txt",
        "*** Move to: moved/dst.txt",
        "*** End Patch",
      ].join("\n");

      const result = await run("apply_patch", { patchText: patch });

      expect(result).toEqual({
        kind: "apply_patch",
        added: ["added/new.txt"],
        modified: ["update.txt"],
        deleted: ["delete.txt"],
        moved: [{ from: "move-src.txt", to: "moved/dst.txt" }],
        isError: false,
      });
      await expect(fs.readFile(path.join(workspaceRoot, "added/new.txt"), "utf8")).resolves.toBe("hello\nworld\n");
      await expect(fs.readFile(path.join(workspaceRoot, "update.txt"), "utf8")).resolves.toBe("line1\nLINE2\nline3\n");
      await expect(fs.stat(path.join(workspaceRoot, "delete.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(path.join(workspaceRoot, "move-src.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(path.join(workspaceRoot, "moved/dst.txt"), "utf8")).resolves.toBe("move me\n");
    });

    it("applies multiple hunks and moves with edits", async () => {
      await fs.writeFile(path.join(workspaceRoot, "multi.txt"), "one\ntwo\nthree\nfour\nfive\n", "utf8");
      const patch = [
        "*** Begin Patch",
        "*** Update File: multi.txt",
        "*** Move to: renamed.txt",
        "@@",
        " one",
        "-two",
        "+TWO",
        "@@",
        " four",
        "-five",
        "+FIVE",
        "*** End Patch",
      ].join("\n");

      const result = await run("apply_patch", { patchText: patch });

      expect(result).toEqual({
        kind: "apply_patch",
        added: [],
        modified: [],
        deleted: [],
        moved: [{ from: "multi.txt", to: "renamed.txt" }],
        isError: false,
      });
      await expect(fs.stat(path.join(workspaceRoot, "multi.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(path.join(workspaceRoot, "renamed.txt"), "utf8")).resolves.toBe(
        "one\nTWO\nthree\nfour\nFIVE\n",
      );
    });

    it("supports update hunks without an @@ header", async () => {
      await fs.writeFile(path.join(workspaceRoot, "simple.txt"), "a\nb\nc\n", "utf8");
      const patch = "*** Begin Patch\n*** Update File: simple.txt\n-b\n+B\n*** End Patch";

      const result = await run("apply_patch", { patchText: patch });

      expect(result.modified).toEqual(["simple.txt"]);
      expect(result.isError).toBe(false);
      await expect(fs.readFile(path.join(workspaceRoot, "simple.txt"), "utf8")).resolves.toBe("a\nB\nc\n");
    });

    it("returns Invalid patch for malformed patches", async () => {
      const missingBegin = await run("apply_patch", {
        patchText: "*** Update File: a.txt\n*** End Patch",
      });
      expect(missingBegin.kind).toBe("error");
      expect(missingBegin.message).toMatch(/^Invalid patch: /);

      const badLine = await run("apply_patch", {
        patchText: "*** Begin Patch\n*** Add File: a.txt\nnot-a-plus-line\n*** End Patch",
      });
      expect(badLine.kind).toBe("error");
      expect(badLine.message).toMatch(/^Invalid patch: /);
    });

    it("returns Invalid patch when update context is missing", async () => {
      await fs.writeFile(path.join(workspaceRoot, "a.txt"), "hello\n", "utf8");
      const patch = "*** Begin Patch\n*** Update File: a.txt\n-nope\n+yes\n*** End Patch";

      const result = await run("apply_patch", { patchText: patch });

      expect(result.kind).toBe("error");
      expect(result.message).toMatch(/^Invalid patch: /);
    });

    it("rejects patch paths outside the workspace", async () => {
      const outsideName = `escape-${path.basename(workspaceRoot)}.txt`;
      const outsidePath = path.join(path.dirname(workspaceRoot), outsideName);
      const patch = `*** Begin Patch\n*** Add File: ../${outsideName}\n+oops\n*** End Patch`;

      const result = await run("apply_patch", { patchText: patch });

      expect(result).toEqual({ kind: "error", message: "path outside workspace" });
      await expect(fs.stat(outsidePath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  describe("path safety", () => {
    it("rejects relative traversal for read, write, and edit", async () => {
      const outsideName = `outside-${path.basename(workspaceRoot)}.txt`;
      const outsidePath = path.join(path.dirname(workspaceRoot), outsideName);
      await fs.writeFile(outsidePath, "secret", "utf8");
      try {
        const rel = `../${outsideName}`;
        expect(await run("read", { path: rel })).toEqual({ kind: "error", message: "path outside workspace" });
        expect(await run("write", { path: rel, content: "x" })).toEqual({ kind: "error", message: "path outside workspace" });
        expect(await run("edit", { path: rel, oldString: "secret", newString: "x" })).toEqual({
          kind: "error",
          message: "path outside workspace",
        });
        await expect(fs.readFile(outsidePath, "utf8")).resolves.toBe("secret");
      } finally {
        await fs.rm(outsidePath, { force: true });
      }
    });

    it("rejects absolute paths outside workspaceRoot", async () => {
      const outsidePath = path.join(os.tmpdir(), `capy-outside-${process.pid}-${Date.now()}.txt`);
      await fs.writeFile(outsidePath, "secret", "utf8");
      try {
        expect(await run("read", { path: outsidePath })).toEqual({ kind: "error", message: "path outside workspace" });
        expect(await run("write", { path: outsidePath, content: "x" })).toEqual({
          kind: "error",
          message: "path outside workspace",
        });
        expect(await run("edit", { path: outsidePath, oldString: "secret", newString: "x" })).toEqual({
          kind: "error",
          message: "path outside workspace",
        });
        await expect(fs.readFile(outsidePath, "utf8")).resolves.toBe("secret");
      } finally {
        await fs.rm(outsidePath, { force: true });
      }
    });

    it("rejects nested traversal that escapes the workspace", async () => {
      const result = await run("read", { path: "sub/../../outside.txt" });

      expect(result).toEqual({ kind: "error", message: "path outside workspace" });
    });
  });

  describe("file_read and file_write", () => {
    it("writes and reads files with sha256", async () => {
      const content = "file handler content";

      const written = await run("file_write", { path: "sub/fw.txt", content });

      expect(written).toEqual({
        kind: "file_write",
        path: "sub/fw.txt",
        bytes: Buffer.byteLength(content),
        sha256: sha256(content),
      });

      const read = await run("file_read", { path: "sub/fw.txt" });

      expect(read).toEqual({
        kind: "file_read",
        content,
        sha256: sha256(content),
      });
    });

    it("returns ENOENT for a missing file_read", async () => {
      const result = await run("file_read", { path: "nope.txt" });

      expect(result).toEqual({ kind: "error", message: "ENOENT: nope.txt" });
    });
  });

  describe("workspace_index", () => {
    it("lists top-level entries", async () => {
      await fs.writeFile(path.join(workspaceRoot, "b.txt"), "b", "utf8");
      await fs.mkdir(path.join(workspaceRoot, "adir"));

      const result = await run("workspace_index", {});

      expect(result).toEqual({ kind: "workspace_index", entries: ["adir", "b.txt"] });
    });

    it("returns an empty list for an empty workspace", async () => {
      const result = await run("workspace_index", {});

      expect(result).toEqual({ kind: "workspace_index", entries: [] });
    });
  });

  describe("git_facts", () => {
    it("reports a failure result for a non-git directory", async () => {
      const result = await run("git_facts", {});

      expect(result).toEqual({ kind: "failure", message: "Not a git repository", isError: true });
    });

    it("reports branch, dirty state and local branches for a git repository", async () => {
      execFileSync("git", ["init", "-b", "main"], { cwd: workspaceRoot, stdio: "ignore" });

      const result = await run("git_facts", {});

      expect(result).toEqual({
        kind: "git_facts",
        branch: "main",
        dirty: false,
        ahead: 0,
        localBranches: [],
        isError: false,
      });
    });
  });

  describe("unknown handlers", () => {
    it("returns null for non-file handlers", async () => {
      expect(await run("bash", { command: "ls" })).toBeNull();
      expect(await run("not_a_handler", {})).toBeNull();
    });
  });
});
