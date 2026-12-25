import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const GIT_TIMEOUT_MS = 5000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const MAX_PATCH_BYTES = 512 * 1024;
const MAX_BLOB_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_BLOB_BASE64_BYTES = 2 * 1024 * 1024;
const MAX_TREE_ENTRIES = 50000;
const MAX_LOG_ENTRIES = 200;
const MAX_REPOS = 64;

function toText(value) {
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value === undefined || value === null) return "";
  return String(value);
}

function runGit(cwd, args, { input = null, encoding = "utf8" } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = execFile(
        "git",
        ["-C", cwd, ...args],
        { timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES, encoding, windowsHide: true },
        (error, stdout, stderr) => {
          if (error) {
            done({
              ok: false,
              code: typeof error.code === "number" ? error.code : null,
              stdout: encoding === "buffer" ? Buffer.alloc(0) : "",
              stderr: toText(stderr) || error.message,
              error,
            });
            return;
          }
          done({
            ok: true,
            code: 0,
            stdout: stdout ?? (encoding === "buffer" ? Buffer.alloc(0) : ""),
            stderr: toText(stderr),
          });
        }
      );
    } catch (error) {
      done({
        ok: false,
        code: null,
        stdout: encoding === "buffer" ? Buffer.alloc(0) : "",
        stderr: error?.message ?? String(error),
        error,
      });
      return;
    }
    if (input !== null && input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

async function gitText(cwd, args, options) {
  const result = await runGit(cwd, args, options);
  if (!result.ok) return undefined;
  return toText(result.stdout).trim();
}

function isInside(base, candidate) {
  return candidate === base || candidate.startsWith(base + path.sep);
}

function resolveRepo(root, repo) {
  let base;
  try {
    base = fs.realpathSync(path.resolve(root));
  } catch {
    base = path.resolve(root);
  }
  let candidate;
  if (repo === undefined || repo === null || repo === "" || repo === ".") {
    candidate = base;
  } else {
    if (typeof repo !== "string" || repo.includes("\0")) return null;
    candidate = path.resolve(base, repo);
    if (!isInside(base, candidate)) return null;
    try {
      candidate = fs.realpathSync(candidate);
    } catch {
      return null;
    }
    if (!isInside(base, candidate)) return null;
  }
  try {
    if (!fs.statSync(candidate).isDirectory()) return null;
  } catch {
    return null;
  }
  return candidate;
}

async function isGitRepo(cwd) {
  try {
    if (!fs.existsSync(path.join(cwd, ".git"))) return false;
  } catch {
    return false;
  }
  const result = await runGit(cwd, ["rev-parse", "--git-dir"]);
  return result.ok;
}

function validRev(rev) {
  if (typeof rev !== "string" || rev.length === 0) return false;
  if (rev.startsWith("-")) return false;
  if (/[\s\0]/.test(rev)) return false;
  return true;
}

function fail(error) {
  return { status: 404, body: { error } };
}

function cleanOid(value) {
  if (value === undefined) return undefined;
  return /^0+$/.test(value) ? undefined : value;
}

function parseManifest(rawStdout, numstatStdout) {
  const entries = new Map();
  const parts = toText(rawStdout).split("\0").filter((part) => part !== "");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    const filePath = parts[i + 1];
    const fields = meta.split(" ");
    if (fields.length < 5) continue;
    const oldMode = cleanOid(fields[0].replace(/^:/, ""));
    const newMode = cleanOid(fields[1]);
    const oldBlob = cleanOid(fields[2]);
    const newBlob = cleanOid(fields[3]);
    const status = fields[4][0];
    const kind = status === "A" ? "added" : status === "D" ? "deleted" : "modified";
    entries.set(filePath, { path: filePath, kind, oldMode, newMode, oldBlob, newBlob });
  }
  for (const part of toText(numstatStdout).split("\0")) {
    if (!part) continue;
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(part);
    if (!match) continue;
    const entry = entries.get(match[3]);
    if (!entry) continue;
    const binary = match[1] === "-";
    entry.binary = binary;
    if (!binary) {
      entry.additions = Number(match[1]);
      entry.deletions = Number(match[2]);
    }
  }
  return [...entries.values()];
}

async function blobSizes(dir, blobs) {
  const sizes = new Map();
  const result = await runGit(
    dir,
    ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
    { input: `${blobs.join("\n")}\n` }
  );
  if (!result.ok) return sizes;
  for (const line of toText(result.stdout).trim().split("\n")) {
    const [oid, type, size] = line.split(" ");
    if (!oid || type !== "blob" || size === undefined) continue;
    const parsed = Number(size);
    if (Number.isFinite(parsed)) sizes.set(oid, parsed);
  }
  return sizes;
}

function describeBlob(buffer) {
  const sizeBytes = buffer.length;
  const binary = buffer.subarray(0, 8192).includes(0);
  if (binary) {
    if (sizeBytes > MAX_BLOB_BASE64_BYTES) return { binary: true, sizeBytes };
    return { binary: true, sizeBytes, base64: buffer.toString("base64") };
  }
  const content = buffer.toString("utf8");
  if (sizeBytes > MAX_BLOB_TEXT_BYTES) {
    return { content: content.slice(0, MAX_BLOB_TEXT_BYTES), sizeBytes, truncated: true };
  }
  return { content, truncated: false, sizeBytes };
}

async function dirtyPathsOf(dir) {
  const result = await runGit(dir, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  if (!result.ok) return [];
  const parts = toText(result.stdout).split("\0").filter((part) => part !== "");
  const paths = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (status.includes("R") || status.includes("C")) i += 1;
    if (filePath) paths.push(filePath);
  }
  return paths;
}

export function createGitTracker({ root, log = null }) {
  const baseRoot = path.resolve(root);
  let seq = 0;
  let epoch = 0;

  const logLine = (message, error) => {
    if (typeof log !== "function") return;
    try {
      log(`${message}: ${error?.message ?? String(error)}`);
    } catch {}
  };

  const guard = async (fn) => {
    try {
      return await fn();
    } catch (error) {
      logLine("gitTracker error", error);
      return fail("git-error");
    }
  };

  const state = () =>
    guard(async () => {
      const candidates = [];
      if (await isGitRepo(baseRoot)) candidates.push({ repo: ".", dir: baseRoot });
      let entries = [];
      try {
        entries = fs.readdirSync(baseRoot, { withFileTypes: true });
      } catch {}
      for (const entry of entries) {
        if (candidates.length >= MAX_REPOS) break;
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const dir = path.join(baseRoot, entry.name);
        if (await isGitRepo(dir)) candidates.push({ repo: entry.name, dir });
      }
      const repos = [];
      for (const { repo, dir } of candidates) {
        const head = await gitText(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]);
        const branch = await gitText(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
        const tree = head ? await gitText(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"]) : undefined;
        const upstream = await gitText(dir, [
          "rev-parse",
          "--abbrev-ref",
          "--symbolic-full-name",
          "@{upstream}",
        ]);
        const dirtyPaths = await dirtyPathsOf(dir);
        repos.push({
          repo,
          branch: branch || undefined,
          head: head || undefined,
          upstream: upstream || undefined,
          dirtyPaths,
          tree: tree || undefined,
        });
      }
      return { status: 200, body: { epoch, seq, repos } };
    });

  const events = async (after = 0, wait = 0) => {
    const cursor = Number.isFinite(Number(after)) ? Math.max(0, Number(after)) : 0;
    const timeout = Number.isFinite(Number(wait)) ? Math.max(0, Number(wait)) : 0;
    void cursor;
    void timeout;
    return { status: 200, body: { epoch, events: [] } };
  };

  const capture = async () => {
    seq += 1;
    epoch += 1;
    return state();
  };

  const diff = (repo, from, to) =>
    guard(async () => {
      const dir = resolveRepo(baseRoot, repo);
      if (!dir) return fail("unknown-repo");
      if (!(await isGitRepo(dir))) return fail("not-a-repo");
      if (!validRev(from) || !validRev(to)) return fail("unknown-rev");
      const raw = await runGit(dir, ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", from, to]);
      if (!raw.ok) return fail("unknown-rev");
      const numstat = await runGit(dir, ["diff", "--numstat", "-z", "--no-renames", from, to]);
      const entries = parseManifest(raw.stdout, numstat.ok ? numstat.stdout : "");
      const blobs = [...new Set(entries.flatMap((entry) => [entry.oldBlob, entry.newBlob]).filter(Boolean))];
      if (blobs.length > 0) {
        const sizes = await blobSizes(dir, blobs);
        for (const entry of entries) {
          if (entry.oldBlob && sizes.has(entry.oldBlob)) entry.oldSizeBytes = sizes.get(entry.oldBlob);
          if (entry.newBlob && sizes.has(entry.newBlob)) entry.newSizeBytes = sizes.get(entry.newBlob);
        }
      }
      return { status: 200, body: { from, to, entries } };
    });

  const patch = (repo, from, to, filePath) =>
    guard(async () => {
      const dir = resolveRepo(baseRoot, repo);
      if (!dir) return fail("unknown-repo");
      if (!(await isGitRepo(dir))) return fail("not-a-repo");
      if (!validRev(from) || !validRev(to)) return fail("unknown-rev");
      if (
        typeof filePath !== "string" ||
        filePath.length === 0 ||
        filePath.includes("\0") ||
        path.isAbsolute(filePath) ||
        filePath.split(/[\\/]/).includes("..")
      ) {
        return fail("invalid-path");
      }
      const result = await runGit(dir, [
        "diff",
        "--unified=3",
        "--full-index",
        "--no-renames",
        "--no-color",
        "--no-ext-diff",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        from,
        to,
        "--",
        filePath,
      ]);
      if (!result.ok) return fail("unknown-rev");
      const text = toText(result.stdout);
      if (text.length > MAX_PATCH_BYTES) {
        return { status: 200, body: { patch: text.slice(0, MAX_PATCH_BYTES), truncated: true } };
      }
      return { status: 200, body: { patch: text, truncated: false } };
    });

  const blob = (repo, oid) =>
    guard(async () => {
      const dir = resolveRepo(baseRoot, repo);
      if (!dir) return fail("unknown-repo");
      if (!(await isGitRepo(dir))) return fail("not-a-repo");
      if (!validRev(oid)) return fail("unknown-object");
      const result = await runGit(dir, ["cat-file", "blob", oid], { encoding: "buffer" });
      if (!result.ok) return fail("unknown-object");
      const buffer = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
      return { status: 200, body: describeBlob(buffer) };
    });

  const files = (repo, tree) =>
    guard(async () => {
      const dir = resolveRepo(baseRoot, repo);
      if (!dir) return fail("unknown-repo");
      if (!(await isGitRepo(dir))) return fail("not-a-repo");
      if (!validRev(tree)) return fail("unknown-tree");
      const result = await runGit(dir, ["ls-tree", "-r", "-l", "-z", tree]);
      if (!result.ok) return fail("unknown-tree");
      const entries = [];
      let truncated = false;
      for (const record of toText(result.stdout).split("\0")) {
        if (!record) continue;
        const tab = record.indexOf("\t");
        if (tab === -1) continue;
        const [mode, type, oid, size] = record.slice(0, tab).split(/\s+/);
        if (type !== "blob" || !mode || !oid || size === undefined) continue;
        if (entries.length >= MAX_TREE_ENTRIES) {
          truncated = true;
          break;
        }
        entries.push({ path: record.slice(tab + 1), oid, mode, size: Number(size) });
      }
      return { status: 200, body: { entries, truncated } };
    });

  const gitLog = (repo, limit = 50) =>
    guard(async () => {
      const dir = resolveRepo(baseRoot, repo);
      if (!dir) return fail("unknown-repo");
      if (!(await isGitRepo(dir))) return fail("not-a-repo");
      const parsedLimit = Number(limit);
      const count = Number.isFinite(parsedLimit)
        ? Math.max(1, Math.min(Math.trunc(parsedLimit), MAX_LOG_ENTRIES))
        : 50;
      const result = await runGit(dir, ["log", `-${count}`, "--format=%H%x00%an%x00%at%x00%s%x01"]);
      if (!result.ok) return fail("unknown-rev");
      const entries = [];
      for (const chunk of toText(result.stdout).split("\x01")) {
        const cleaned = chunk.replace(/^\n/, "");
        if (!cleaned) continue;
        const fields = cleaned.split("\0");
        if (fields.length !== 4) continue;
        entries.push({
          sha: fields[0],
          author: fields[1],
          at: Number(fields[2]) * 1000,
          subject: fields[3],
        });
      }
      return { status: 200, body: { entries } };
    });

  const resolve = (repo, rev) =>
    guard(async () => {
      const dir = resolveRepo(baseRoot, repo);
      if (!dir) return fail("unknown-repo");
      if (!(await isGitRepo(dir))) return fail("not-a-repo");
      if (!validRev(rev)) return fail("unknown-rev");
      const result = await runGit(dir, ["rev-parse", "--verify", "--quiet", `${rev}^{}`]);
      if (!result.ok) return fail("unknown-rev");
      const sha = toText(result.stdout).trim();
      if (!sha) return fail("unknown-rev");
      return { status: 200, body: { sha } };
    });

  const mergeBase = (repo, a, b) =>
    guard(async () => {
      const dir = resolveRepo(baseRoot, repo);
      if (!dir) return fail("unknown-repo");
      if (!(await isGitRepo(dir))) return fail("not-a-repo");
      if (!validRev(a) || !validRev(b)) return fail("unresolvable-pair");
      const result = await runGit(dir, ["merge-base", a, b]);
      if (!result.ok) return fail("unresolvable-pair");
      const sha = toText(result.stdout).trim();
      if (!sha) return fail("unresolvable-pair");
      return { status: 200, body: { sha } };
    });

  return { state, events, capture, diff, patch, blob, files, log: gitLog, resolve, mergeBase };
}
