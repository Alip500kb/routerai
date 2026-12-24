// Headless Capy device workspace registry.
//
// The desktop app keeps jam worktrees under ~/.capy/worktrees/jam_<ulid> and
// exposes them to the Capy server through the device tunnel. The headless
// device mirrors that layout with plain directories: git worktree creation is
// a no-op here, and every jam_* directory under worktreeBase is a workspace.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const GIT_STATUS_TIMEOUT_MS = 5000;

function isInside(base, target) {
  if (target === base) return true;
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return target.startsWith(prefix);
}

function isStrictlyInside(base, target) {
  return target !== base && isInside(base, target);
}

function emptyDirty() {
  return { modified: 0, untracked: 0 };
}

function countDirty(root) {
  const dirty = emptyDirty();
  try {
    const out = execFileSync("git", ["-C", root, "status", "--porcelain"], {
      encoding: "utf8",
      timeout: GIT_STATUS_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of out.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith("??")) dirty.untracked += 1;
      else dirty.modified += 1;
    }
  } catch {
    // Best effort: a missing git binary or a non-repo workspace reports clean.
  }
  return dirty;
}

export class WorkspaceRegistry {
  constructor({
    worktreeBase = process.env.CAPY_WORKTREE_BASE || path.join(os.homedir(), ".capy", "worktrees"),
    log = null,
  } = {}) {
    this._worktreeBase = path.resolve(worktreeBase);
    this.log = log;
  }

  get worktreeBase() {
    return this._worktreeBase;
  }

  scan() {
    let entries;
    try {
      entries = fs.readdirSync(this._worktreeBase, { withFileTypes: true });
    } catch {
      return [];
    }
    const out = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("jam_")) continue;
      out.push({
        root: path.join(this._worktreeBase, entry.name),
        state: "active",
        commit: "",
        dirty: emptyDirty(),
        createdJamId: entry.name,
        checkouts: [],
      });
    }
    out.sort((a, b) => (a.createdJamId < b.createdJamId ? -1 : a.createdJamId > b.createdJamId ? 1 : 0));
    return out;
  }

  list({ activeRoots, roots, dirty } = {}) {
    let entries = this.scan();

    if (Array.isArray(roots)) {
      const wanted = new Set(roots.map((root) => path.resolve(String(root))));
      entries = entries.filter((entry) => wanted.has(entry.root));
    }

    if (Array.isArray(activeRoots) && activeRoots.length > 0) {
      const active = new Set(activeRoots.map((root) => path.resolve(String(root))));
      for (const entry of entries) {
        entry.state = active.has(entry.root) ? "active" : "unused";
      }
    }

    if (dirty === true) {
      for (const entry of entries) {
        entry.dirty = countDirty(entry.root);
      }
    }

    return { kind: "worktree_list", entries };
  }

  ensure({ root } = {}) {
    if (typeof root !== "string" || !root || !path.isAbsolute(root)) {
      throw new Error("root outside worktreeBase");
    }
    const resolved = path.resolve(root);
    if (!isStrictlyInside(this._worktreeBase, resolved)) {
      throw new Error("root outside worktreeBase");
    }

    const existed = fs.existsSync(resolved);
    if (!existed) fs.mkdirSync(resolved, { recursive: true });

    // Headless host workspaces are plain directories; git worktree checkouts
    // requested by the desktop protocol are intentionally not created.
    return { root: resolved, created: !existed, checkouts: [] };
  }

  get(root) {
    if (typeof root !== "string" || !root || !path.isAbsolute(root)) return null;
    const resolved = path.resolve(root);
    if (!isStrictlyInside(this._worktreeBase, resolved)) return null;
    try {
      if (!fs.statSync(resolved).isDirectory()) return null;
    } catch {
      return null;
    }
    return { root: resolved, cwd: resolved };
  }

  resolvePath(root, relPath) {
    const base = path.resolve(root);
    const target = path.resolve(base, relPath == null ? "" : String(relPath));
    if (!isInside(base, target)) {
      throw new Error("path outside workspace");
    }
    return target;
  }

  roots() {
    return this.scan().map((entry) => entry.root);
  }

  announce() {
    return { type: "workspaces-changed", workspaces: [] };
  }
}
