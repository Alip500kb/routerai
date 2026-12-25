import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const DEFAULT_READ_LIMIT = 2000;
const TRUNCATION_SUFFIX = "\n...[truncated]";
const SECTION_HEADER_PREFIXES = ["*** Add File: ", "*** Update File: ", "*** Delete File: "];

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function reportError(log, message) {
  if (typeof log === "function") {
    try {
      log(message);
    } catch {
      // logging must never break a handler
    }
  }
}

function resolveWorkspacePath(rawPath, { cwd, workspaceRoot }) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return { error: { kind: "error", message: "path is required" } };
  }
  const root = path.resolve(workspaceRoot || cwd || process.cwd());
  const base = path.resolve(cwd || root);
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(base, rawPath);
  const rel = path.relative(root, resolved);
  const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  if (!inside) {
    return { error: { kind: "error", message: "path outside workspace" } };
  }
  return { resolved, root };
}

function errorResult(err, rawPath, log) {
  if (err && err.code === "ENOENT") {
    return { kind: "error", message: `ENOENT: ${rawPath}` };
  }
  reportError(log, `[capyDevice] file handler error for ${rawPath}: ${err?.message || err}`);
  return { kind: "error", message: err?.message || String(err) };
}

function normalizeContent(value) {
  if (typeof value === "string") return value;
  if (value == null) return "";
  return String(value);
}

function normalizeOffset(value) {
  if (value == null) return 1;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.floor(n);
}

function normalizeLimit(value) {
  if (value == null) return DEFAULT_READ_LIMIT;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_READ_LIMIT;
  return Math.floor(n);
}

async function handleRead(params, ctx) {
  const rawPath = params.path;
  const target = resolveWorkspacePath(rawPath, ctx);
  if (target.error) return target.error;
  let buffer;
  try {
    buffer = await fs.readFile(target.resolved);
  } catch (err) {
    return errorResult(err, rawPath, ctx.log);
  }
  const fullContent = buffer.toString("utf8");
  const lines = fullContent.split("\n");
  const totalLines = lines.length;
  const offset = normalizeOffset(params.offset);
  const limit = normalizeLimit(params.limit);
  let content = lines.slice(offset - 1, offset - 1 + limit).join("\n");
  const maxChars = params.maxChars;
  if (typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars >= 0 && content.length > maxChars) {
    content = content.slice(0, maxChars) + TRUNCATION_SUFFIX;
  }
  return {
    kind: "read",
    content,
    offset,
    totalLines,
    sha256: sha256Hex(buffer),
    isError: false,
  };
}

async function handleWrite(params, ctx, kind) {
  const rawPath = params.path;
  const target = resolveWorkspacePath(rawPath, ctx);
  if (target.error) return target.error;
  const content = normalizeContent(params.content);
  try {
    await fs.mkdir(path.dirname(target.resolved), { recursive: true });
    await fs.writeFile(target.resolved, content, "utf8");
  } catch (err) {
    return errorResult(err, rawPath, ctx.log);
  }
  const bytes = Buffer.byteLength(content, "utf8");
  const sha256 = sha256Hex(content);
  if (kind === "file_write") {
    return { kind: "file_write", path: rawPath, bytes, sha256 };
  }
  return { kind: "write", path: rawPath, bytes, sha256, isError: false };
}

async function handleEdit(params, ctx) {
  const rawPath = params.path;
  const target = resolveWorkspacePath(rawPath, ctx);
  if (target.error) return target.error;
  const oldString = params.oldString;
  const newString = params.newString;
  if (typeof oldString !== "string" || typeof newString !== "string") {
    return { kind: "error", message: "old_string and new_string are required" };
  }
  if (oldString === newString) {
    return { kind: "error", message: "old_string and new_string are identical" };
  }
  if (oldString.length === 0) {
    return { kind: "error", message: "old_string must not be empty" };
  }
  let content;
  try {
    content = await fs.readFile(target.resolved, "utf8");
  } catch (err) {
    return errorResult(err, rawPath, ctx.log);
  }
  let count = 0;
  let searchFrom = 0;
  let firstIndex = -1;
  while (searchFrom <= content.length - oldString.length) {
    const found = content.indexOf(oldString, searchFrom);
    if (found === -1) break;
    if (firstIndex === -1) firstIndex = found;
    count += 1;
    searchFrom = found + oldString.length;
  }
  if (count === 0) {
    return { kind: "error", message: `old_string not found in ${rawPath}` };
  }
  if (count > 1 && !params.replaceAll) {
    return { kind: "error", message: `old_string is not unique in ${rawPath} (${count} occurrences)` };
  }
  const updated = params.replaceAll
    ? content.split(oldString).join(newString)
    : content.slice(0, firstIndex) + newString + content.slice(firstIndex + oldString.length);
  try {
    await fs.writeFile(target.resolved, updated, "utf8");
  } catch (err) {
    return errorResult(err, rawPath, ctx.log);
  }
  return {
    kind: "edit",
    path: rawPath,
    replacements: count,
    sha256: sha256Hex(updated),
    isError: false,
  };
}

async function handleFileRead(params, ctx) {
  const rawPath = params.path;
  const target = resolveWorkspacePath(rawPath, ctx);
  if (target.error) return target.error;
  let buffer;
  try {
    buffer = await fs.readFile(target.resolved);
  } catch (err) {
    return errorResult(err, rawPath, ctx.log);
  }
  return {
    kind: "file_read",
    content: buffer.toString("utf8"),
    sha256: sha256Hex(buffer),
  };
}

function isSectionHeader(line) {
  return (
    line === "*** Begin Patch" ||
    line === "*** End Patch" ||
    SECTION_HEADER_PREFIXES.some((prefix) => line.startsWith(prefix))
  );
}

function parsePatch(patchText) {
  if (typeof patchText !== "string") {
    return { error: "patchText must be a string" };
  }
  const allLines = patchText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  let start = 0;
  while (start < allLines.length && allLines[start].trim() === "") start += 1;
  let end = allLines.length - 1;
  while (end >= start && allLines[end].trim() === "") end -= 1;
  if (start > end || allLines[start].trim() !== "*** Begin Patch") {
    return { error: "missing *** Begin Patch" };
  }
  if (allLines[end].trim() !== "*** End Patch") {
    return { error: "missing *** End Patch" };
  }
  const lines = allLines.slice(start + 1, end);
  const ops = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    if (line.startsWith("*** Add File: ")) {
      const rawPath = line.slice("*** Add File: ".length).trim();
      if (!rawPath) return { error: "Add File requires a path" };
      i += 1;
      const contentLines = [];
      while (i < lines.length && !lines[i].startsWith("*** ")) {
        const contentLine = lines[i];
        if (contentLine === "") {
          i += 1;
          continue;
        }
        if (!contentLine.startsWith("+")) {
          return { error: `invalid Add File line: ${contentLine}` };
        }
        contentLines.push(contentLine.slice(1));
        i += 1;
      }
      const content = contentLines.length > 0 ? `${contentLines.join("\n")}\n` : "";
      ops.push({ type: "add", path: rawPath, content });
      continue;
    }
    if (line.startsWith("*** Update File: ")) {
      const rawPath = line.slice("*** Update File: ".length).trim();
      if (!rawPath) return { error: "Update File requires a path" };
      i += 1;
      let moveTo = null;
      const hunks = [];
      let currentHunk = null;
      while (i < lines.length) {
        const updateLine = lines[i];
        if (isSectionHeader(updateLine)) break;
        if (updateLine.startsWith("*** Move to: ")) {
          const destination = updateLine.slice("*** Move to: ".length).trim();
          if (!destination) return { error: "Move to requires a path" };
          if (moveTo !== null) return { error: "duplicate Move to in Update File" };
          moveTo = destination;
          i += 1;
          continue;
        }
        if (updateLine === "*** End of File") {
          i += 1;
          continue;
        }
        if (updateLine.startsWith("*** ")) {
          return { error: `unexpected line in Update File: ${updateLine}` };
        }
        if (updateLine.startsWith("@@")) {
          const anchor = updateLine.length > 2 ? updateLine.slice(2).trim() : "";
          currentHunk = { anchor: anchor || null, lines: [] };
          hunks.push(currentHunk);
          i += 1;
          continue;
        }
        if (updateLine === "" || updateLine.startsWith(" ") || updateLine.startsWith("-") || updateLine.startsWith("+")) {
          if (!currentHunk) {
            currentHunk = { anchor: null, lines: [] };
            hunks.push(currentHunk);
          }
          const type = updateLine === "" ? " " : updateLine[0];
          const text = updateLine === "" ? "" : updateLine.slice(1);
          currentHunk.lines.push({ type, text });
          i += 1;
          continue;
        }
        return { error: `invalid Update File line: ${updateLine}` };
      }
      ops.push({ type: "update", path: rawPath, moveTo, hunks });
      continue;
    }
    if (line.startsWith("*** Delete File: ")) {
      const rawPath = line.slice("*** Delete File: ".length).trim();
      if (!rawPath) return { error: "Delete File requires a path" };
      i += 1;
      while (i < lines.length && !isSectionHeader(lines[i])) {
        if (lines[i].startsWith("*** ")) {
          return { error: `unexpected line in Delete File: ${lines[i]}` };
        }
        if (lines[i].trim() !== "") {
          return { error: `invalid Delete File line: ${lines[i]}` };
        }
        i += 1;
      }
      ops.push({ type: "delete", path: rawPath });
      continue;
    }
    if (line.startsWith("*** Move to: ")) {
      return { error: "Move to must be inside an Update File section" };
    }
    if (line === "*** End Patch") {
      return { error: "unexpected *** End Patch" };
    }
    if (line === "*** Begin Patch") {
      return { error: "unexpected *** Begin Patch" };
    }
    return { error: `unexpected line: ${line}` };
  }
  return { ops };
}

function applyUpdateHunks(content, hunks, rawPath) {
  const lines = content.split("\n");
  let searchStart = 0;
  for (const hunk of hunks) {
    const oldLines = [];
    const newLines = [];
    for (const entry of hunk.lines) {
      if (entry.type === " " || entry.type === "-") oldLines.push(entry.text);
      if (entry.type === " " || entry.type === "+") newLines.push(entry.text);
    }
    let anchorIndex = -1;
    if (hunk.anchor) {
      for (let idx = searchStart; idx < lines.length; idx += 1) {
        if (lines[idx].includes(hunk.anchor)) {
          anchorIndex = idx;
          break;
        }
      }
      if (anchorIndex === -1) {
        for (let idx = 0; idx < searchStart; idx += 1) {
          if (lines[idx].includes(hunk.anchor)) {
            anchorIndex = idx;
            break;
          }
        }
      }
      if (anchorIndex === -1) {
        return { error: `failed to find context "${hunk.anchor}" in ${rawPath}` };
      }
    }
    if (oldLines.length === 0) {
      const insertAt = anchorIndex >= searchStart ? anchorIndex + 1 : searchStart;
      lines.splice(insertAt, 0, ...newLines);
      searchStart = insertAt + newLines.length;
      continue;
    }
    const from = anchorIndex >= searchStart ? anchorIndex : searchStart;
    let matchIndex = -1;
    for (let idx = from; idx <= lines.length - oldLines.length; idx += 1) {
      let matches = true;
      for (let j = 0; j < oldLines.length; j += 1) {
        if (lines[idx + j] !== oldLines[j]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        matchIndex = idx;
        break;
      }
    }
    if (matchIndex === -1) {
      return { error: `failed to find context in ${rawPath}` };
    }
    lines.splice(matchIndex, oldLines.length, ...newLines);
    searchStart = matchIndex + newLines.length;
  }
  return { content: lines.join("\n") };
}

async function handleApplyPatch(params, ctx) {
  const parsed = parsePatch(params.patchText);
  if (parsed.error) {
    return { kind: "error", message: `Invalid patch: ${parsed.error}` };
  }
  const resolvedOps = [];
  for (const op of parsed.ops) {
    const target = resolveWorkspacePath(op.path, ctx);
    if (target.error) return target.error;
    let moveResolved = null;
    if (op.moveTo) {
      const moveTarget = resolveWorkspacePath(op.moveTo, ctx);
      if (moveTarget.error) return moveTarget.error;
      moveResolved = moveTarget.resolved;
    }
    resolvedOps.push({ ...op, resolved: target.resolved, moveResolved });
  }
  const result = {
    kind: "apply_patch",
    added: [],
    modified: [],
    deleted: [],
    moved: [],
    isError: false,
  };
  try {
    for (const op of resolvedOps) {
      if (op.type === "add") {
        await fs.mkdir(path.dirname(op.resolved), { recursive: true });
        await fs.writeFile(op.resolved, op.content, "utf8");
        result.added.push(op.path);
        continue;
      }
      if (op.type === "delete") {
        try {
          await fs.unlink(op.resolved);
        } catch (err) {
          if (err && err.code === "ENOENT") {
            return { kind: "error", message: `Invalid patch: file not found: ${op.path}` };
          }
          throw err;
        }
        result.deleted.push(op.path);
        continue;
      }
      if (op.type === "update") {
        let content;
        try {
          content = await fs.readFile(op.resolved, "utf8");
        } catch (err) {
          if (err && err.code === "ENOENT") {
            return { kind: "error", message: `Invalid patch: file not found: ${op.path}` };
          }
          throw err;
        }
        const updated = applyUpdateHunks(content, op.hunks, op.path);
        if (updated.error) {
          return { kind: "error", message: `Invalid patch: ${updated.error}` };
        }
        if (op.moveTo) {
          await fs.mkdir(path.dirname(op.moveResolved), { recursive: true });
          await fs.writeFile(op.moveResolved, updated.content, "utf8");
          if (op.moveResolved !== op.resolved) {
            await fs.unlink(op.resolved);
          }
          result.moved.push({ from: op.path, to: op.moveTo });
        } else {
          await fs.writeFile(op.resolved, updated.content, "utf8");
          result.modified.push(op.path);
        }
      }
    }
  } catch (err) {
    reportError(ctx.log, `[capyDevice] apply_patch failed: ${err?.message || err}`);
    return { kind: "error", message: err?.message || String(err) };
  }
  return result;
}

async function handleWorkspaceIndex(ctx) {
  const root = path.resolve(ctx.workspaceRoot || ctx.cwd || process.cwd());
  let entries = [];
  try {
    const dirents = await fs.readdir(root, { withFileTypes: true });
    entries = dirents.map((dirent) => dirent.name).sort();
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      reportError(ctx.log, `[capyDevice] workspace_index failed: ${err?.message || err}`);
    }
    entries = [];
  }
  return { kind: "workspace_index", entries };
}

function runGit(args, cwd) {
  try {
    const result = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.error || result.status !== 0) return null;
    return (result.stdout || "").trim();
  } catch {
    return null;
  }
}

async function handleGitFacts(ctx, params = {}) {
  const root = path.resolve(ctx.workspaceRoot || ctx.cwd || process.cwd());
  const inside = runGit(["-C", root, "rev-parse", "--is-inside-work-tree"], root);
  if (inside !== "true") {
    return { kind: "failure", message: "Not a git repository", isError: true };
  }
  let branch = runGit(["-C", root, "symbolic-ref", "--short", "-q", "HEAD"], root);
  if (!branch) branch = runGit(["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], root) || "HEAD";
  const base = typeof params.base === "string" && params.base ? params.base : undefined;
  const dirty = Boolean(runGit(["-C", root, "status", "--porcelain"], root));
  let ahead = 0;
  if (base) {
    const count = runGit(["-C", root, "rev-list", "--count", `origin/${base}..HEAD`], root);
    ahead = count ? Number(count) || 0 : 0;
  }
  const localBranches = (runGit(["-C", root, "branch", "--format=%(refname:short)"], root) || "")
    .split("\n")
    .map((name) => name.trim())
    .filter(Boolean);
  return {
    kind: "git_facts",
    branch,
    ...(base ? { base } : {}),
    dirty,
    ahead,
    localBranches,
    isError: false,
  };
}

export async function runFileHandler({ handler, params = {}, cwd, workspaceRoot, log = null } = {}) {
  const ctx = { cwd, workspaceRoot, log };
  const p = params && typeof params === "object" ? params : {};
  switch (handler) {
    case "read":
      return handleRead(p, ctx);
    case "write":
      return handleWrite(p, ctx, "write");
    case "edit":
      return handleEdit(p, ctx);
    case "apply_patch":
      return handleApplyPatch(p, ctx);
    case "file_read":
      return handleFileRead(p, ctx);
    case "file_write":
      return handleWrite(p, ctx, "file_write");
    case "workspace_index":
      return handleWorkspaceIndex(ctx);
    case "git_facts":
      return handleGitFacts(ctx, p);
    default:
      return null;
  }
}
