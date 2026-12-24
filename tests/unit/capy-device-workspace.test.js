import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceRegistry } from "../../open-sse/services/capyDevice/workspace.js";

const tempDirs = [];

function makeTempDir(prefix = "capy-workspace-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRegistry() {
  const base = makeTempDir();
  return { base, registry: new WorkspaceRegistry({ worktreeBase: base }) };
}

function makeJamDir(base, name) {
  const root = path.join(base, name);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

const hasGit = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("WorkspaceRegistry", () => {
  describe("scan", () => {
    it("finds only jam_* directories and returns the worktree entry shape", () => {
      const { base, registry } = makeRegistry();
      const jamA = makeJamDir(base, "jam_01AAA");
      const jamB = makeJamDir(base, "jam_01BBB");
      makeJamDir(base, "other_dir");
      fs.writeFileSync(path.join(base, "jam_01FILE"), "not a directory");

      expect(registry.scan()).toEqual([
        {
          root: jamA,
          state: "active",
          commit: "",
          dirty: { modified: 0, untracked: 0 },
          createdJamId: "jam_01AAA",
          checkouts: [],
        },
        {
          root: jamB,
          state: "active",
          commit: "",
          dirty: { modified: 0, untracked: 0 },
          createdJamId: "jam_01BBB",
          checkouts: [],
        },
      ]);
    });

    it("returns an empty list when worktreeBase does not exist", () => {
      const base = path.join(makeTempDir(), "missing");
      const registry = new WorkspaceRegistry({ worktreeBase: base });
      expect(registry.scan()).toEqual([]);
    });
  });

  describe("list", () => {
    it("returns worktree_list entries and filters by roots", () => {
      const { base, registry } = makeRegistry();
      const jamA = makeJamDir(base, "jam_A");
      const jamB = makeJamDir(base, "jam_B");
      const jamC = makeJamDir(base, "jam_C");

      const all = registry.list();
      expect(all.kind).toBe("worktree_list");
      expect(all.entries.map((entry) => entry.root)).toEqual([jamA, jamB, jamC]);

      const filtered = registry.list({ roots: [jamC, jamA] });
      expect(filtered.kind).toBe("worktree_list");
      expect(filtered.entries.map((entry) => entry.root)).toEqual([jamA, jamC]);

      expect(registry.list({ roots: [] }).entries).toEqual([]);
    });

    it("marks activeRoots as active and the rest as unused", () => {
      const { base, registry } = makeRegistry();
      const jamA = makeJamDir(base, "jam_A");
      const jamB = makeJamDir(base, "jam_B");

      const { entries } = registry.list({ activeRoots: [jamB] });
      expect(entries.find((entry) => entry.root === jamA).state).toBe("unused");
      expect(entries.find((entry) => entry.root === jamB).state).toBe("active");
    });

    it.skipIf(!hasGit)("computes modified and untracked counts when dirty is true", () => {
      const { base, registry } = makeRegistry();
      const jamA = makeJamDir(base, "jam_A");
      const jamB = makeJamDir(base, "jam_B");

      expect(spawnSync("git", ["init", "-q"], { cwd: jamA }).status).toBe(0);
      fs.writeFileSync(path.join(jamA, "tracked.txt"), "one\n");
      expect(spawnSync("git", ["-C", jamA, "add", "tracked.txt"]).status).toBe(0);
      fs.writeFileSync(path.join(jamA, "tracked.txt"), "two\n");
      fs.writeFileSync(path.join(jamA, "untracked.txt"), "new\n");

      const { entries } = registry.list({ dirty: true });
      expect(entries.find((entry) => entry.root === jamA).dirty).toEqual({ modified: 1, untracked: 1 });
      expect(entries.find((entry) => entry.root === jamB).dirty).toEqual({ modified: 0, untracked: 0 });
    });
  });

  describe("ensure", () => {
    it("creates a missing workspace directory and reports created true once", () => {
      const { base, registry } = makeRegistry();
      const root = path.join(base, "jam_new");

      const first = registry.ensure({ root, checkouts: [{ repo: "x" }], createdJamId: "jam_new" });
      expect(first).toEqual({ root, created: true, checkouts: [] });
      expect(fs.statSync(root).isDirectory()).toBe(true);

      const second = registry.ensure({ root });
      expect(second).toEqual({ root, created: false, checkouts: [] });
    });

    it("rejects roots outside worktreeBase", () => {
      const { base, registry } = makeRegistry();
      const outside = path.join(base, "..", "jam_outside");

      expect(() => registry.ensure({ root: outside })).toThrow("root outside worktreeBase");
      expect(() => registry.ensure({ root: `${base}-evil/jam_x` })).toThrow("root outside worktreeBase");
      expect(() => registry.ensure({ root: "jam_relative" })).toThrow("root outside worktreeBase");
      expect(() => registry.ensure({ root: base })).toThrow("root outside worktreeBase");
      expect(fs.existsSync(outside)).toBe(false);
    });
  });

  describe("get", () => {
    it("returns root and cwd for an existing workspace inside worktreeBase", () => {
      const { base, registry } = makeRegistry();
      const root = makeJamDir(base, "jam_A");
      expect(registry.get(root)).toEqual({ root, cwd: root });
    });

    it("returns null for unknown, outside, or non-directory roots", () => {
      const { base, registry } = makeRegistry();
      const outside = makeTempDir();
      const file = path.join(base, "jam_file");
      fs.writeFileSync(file, "x");

      expect(registry.get(path.join(base, "jam_missing"))).toBeNull();
      expect(registry.get(outside)).toBeNull();
      expect(registry.get(path.join(base, "..", "jam_outside"))).toBeNull();
      expect(registry.get(file)).toBeNull();
      expect(registry.get(base)).toBeNull();
    });
  });

  describe("resolvePath", () => {
    it("resolves paths inside the workspace root", () => {
      const { base, registry } = makeRegistry();
      const root = makeJamDir(base, "jam_A");

      expect(registry.resolvePath(root, "src/index.js")).toBe(path.join(root, "src", "index.js"));
      expect(registry.resolvePath(root, "a/../b.txt")).toBe(path.join(root, "b.txt"));
      expect(registry.resolvePath(root, ".")).toBe(root);
    });

    it("rejects path traversal escapes", () => {
      const { base, registry } = makeRegistry();
      const root = makeJamDir(base, "jam_A");
      makeJamDir(base, "jam_AB");

      expect(() => registry.resolvePath(root, "../escape.txt")).toThrow("path outside workspace");
      expect(() => registry.resolvePath(root, "a/../../escape.txt")).toThrow("path outside workspace");
      expect(() => registry.resolvePath(root, "../jam_AB/file.txt")).toThrow("path outside workspace");
      expect(() => registry.resolvePath(root, "/etc/passwd")).toThrow("path outside workspace");
    });
  });

  describe("roots, announce, and worktreeBase", () => {
    it("lists root paths from scan", () => {
      const { base, registry } = makeRegistry();
      const jamA = makeJamDir(base, "jam_A");
      const jamB = makeJamDir(base, "jam_B");
      makeJamDir(base, "not_a_jam");
      expect(registry.roots()).toEqual([jamA, jamB]);
    });

    it("announces an empty linked-folder list", () => {
      const { registry } = makeRegistry();
      expect(registry.announce()).toEqual({ type: "workspaces-changed", workspaces: [] });
    });

    it("exposes worktreeBase and honors CAPY_WORKTREE_BASE", () => {
      const base = makeTempDir();
      expect(new WorkspaceRegistry({ worktreeBase: base }).worktreeBase).toBe(path.resolve(base));

      const previous = process.env.CAPY_WORKTREE_BASE;
      process.env.CAPY_WORKTREE_BASE = base;
      try {
        expect(new WorkspaceRegistry().worktreeBase).toBe(path.resolve(base));
      } finally {
        if (previous === undefined) delete process.env.CAPY_WORKTREE_BASE;
        else process.env.CAPY_WORKTREE_BASE = previous;
      }
    });
  });
});
