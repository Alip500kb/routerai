import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let mod;
let tmpRoot;

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-capy-window-"));
  process.env.DATA_DIR = path.join(tmpRoot, "data");
  mod = await import("../../src/lib/oauth/services/capyBrowserWindow.js");
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("findChromiumBrowser", () => {
  it("finds the first Chromium browser on PATH", () => {
    const binDir = path.join(tmpRoot, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const brave = path.join(binDir, "brave-browser");
    fs.writeFileSync(brave, "#!/bin/sh\n");
    const found = mod.findChromiumBrowser({ env: { PATH: binDir }, exists: fs.existsSync });
    expect(found).toEqual({ name: "brave-browser", path: brave });
  });

  it("prefers brave over chrome when both exist", () => {
    const binDir = path.join(tmpRoot, "bin2");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "google-chrome"), "");
    fs.writeFileSync(path.join(binDir, "brave-browser"), "");
    const found = mod.findChromiumBrowser({ env: { PATH: binDir }, exists: fs.existsSync });
    expect(found?.name).toBe("brave-browser");
  });

  it("returns null when no browser is installed", () => {
    expect(mod.findChromiumBrowser({ env: { PATH: path.join(tmpRoot, "empty") }, exists: () => false })).toBeNull();
  });
});

describe("buildCapyLoginWindowArgs", () => {
  it("uses a dedicated profile and app window for the login URL", () => {
    const args = mod.buildCapyLoginWindowArgs("https://accounts.google.com/x", { profileDir: "/tmp/prof" });
    expect(args).toContain("--user-data-dir=/tmp/prof");
    expect(args).toContain("--app=https://accounts.google.com/x");
    expect(args).toContain("--class=xrouter-capy-sso");
    expect(args).toContain("--no-first-run");
    expect(args).toContain("--remote-debugging-port=0");
    expect(args).toContain("--remote-allow-origins=*");
  });
});

describe("openCapyLoginWindow", () => {
  it("spawns the browser detached with the login URL and starts the CDP watcher", () => {
    const calls = [];
    const watched = [];
    const spawnFn = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      return { unref() {}, on() {}, kill() {} };
    };
    const result = mod.openCapyLoginWindow("https://accounts.google.com/x", {
      profileDir: path.join(tmpRoot, "profile"),
      env: { DISPLAY: ":0", PATH: "/usr/bin" },
      findBrowser: () => ({ name: "brave-browser", path: "/usr/bin/brave-browser" }),
      spawnFn,
      watchFn: (opts) => {
        watched.push(opts);
        return { ready: Promise.resolve({ attached: true }), done: new Promise(() => {}), close() {} };
      },
    });
    expect(result.opened).toBe(true);
    expect(result.browser).toBe("brave-browser");
    expect(calls).toHaveLength(1);
    expect(calls[0].bin).toBe("/usr/bin/brave-browser");
    expect(calls[0].args).toContain(`--user-data-dir=${path.join(tmpRoot, "profile")}`);
    expect(calls[0].args).toContain("--app=https://accounts.google.com/x");
    expect(calls[0].args).toContain("--remote-debugging-port=0");
    expect(calls[0].opts.detached).toBe(true);
    expect(fs.existsSync(path.join(tmpRoot, "profile"))).toBe(true);
    expect(watched).toHaveLength(1);
    expect(watched[0].profileDir).toBe(path.join(tmpRoot, "profile"));
    result.handle.close();
  });

  it("closes the previous login window before opening a new one", () => {
    let closed = 0;
    const spawnFn = () => ({ unref() {}, on() {}, kill() { closed += 1; } });
    const watchFn = () => ({ ready: Promise.resolve({ attached: true }), done: new Promise(() => {}), close() {} });
    const opts = {
      profileDir: path.join(tmpRoot, "profile-close"),
      env: { DISPLAY: ":0" },
      findBrowser: () => ({ name: "brave-browser", path: "/usr/bin/brave-browser" }),
      spawnFn,
      watchFn,
    };
    const first = mod.openCapyLoginWindow("https://accounts.google.com/1", opts);
    const second = mod.openCapyLoginWindow("https://accounts.google.com/2", opts);
    expect(closed).toBe(1);
    expect(first.opened).toBe(true);
    expect(second.opened).toBe(true);
    second.handle.close();
  });

  it("reports no-display when neither DISPLAY nor WAYLAND_DISPLAY is set", () => {
    const result = mod.openCapyLoginWindow("https://accounts.google.com/x", {
      env: { PATH: "/usr/bin" },
      findBrowser: () => ({ name: "brave-browser", path: "/usr/bin/brave-browser" }),
      spawnFn: () => {
        throw new Error("should not spawn");
      },
    });
    expect(result).toEqual({ opened: false, reason: "no-display" });
  });

  it("reports no-browser when no Chromium browser is installed", () => {
    const result = mod.openCapyLoginWindow("https://accounts.google.com/x", {
      env: { DISPLAY: ":0" },
      findBrowser: () => null,
      spawnFn: () => {
        throw new Error("should not spawn");
      },
    });
    expect(result).toEqual({ opened: false, reason: "no-browser" });
  });

  it("reports spawn failures without throwing", () => {
    const result = mod.openCapyLoginWindow("https://accounts.google.com/x", {
      profileDir: path.join(tmpRoot, "profile2"),
      env: { WAYLAND_DISPLAY: "wayland-1" },
      findBrowser: () => ({ name: "brave-browser", path: "/usr/bin/brave-browser" }),
      spawnFn: () => {
        throw new Error("spawn ENOENT");
      },
    });
    expect(result).toEqual({ opened: false, reason: "spawn ENOENT" });
  });
});
