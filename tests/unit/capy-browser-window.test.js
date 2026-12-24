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
  });

  it("does not enable remote debugging (Google blocks sign-in in automated browsers)", () => {
    const args = mod.buildCapyLoginWindowArgs("https://accounts.google.com/x", { profileDir: "/tmp/prof" });
    expect(args.some((arg) => arg.startsWith("--remote-debugging"))).toBe(false);
    expect(args.some((arg) => arg.startsWith("--remote-allow-origins"))).toBe(false);
  });
});

describe("seedCapyLoginProfilePrefs", () => {
  it("allows capy:// launches from Clerk's callback origin in the dedicated profile", () => {
    const profileDir = path.join(tmpRoot, "seed-profile");
    expect(mod.seedCapyLoginProfilePrefs(profileDir)).toBe(true);
    const prefs = JSON.parse(fs.readFileSync(path.join(profileDir, "Default", "Preferences"), "utf8"));
    expect(prefs.protocol_handler.allowed_origin_protocol_pairs).toEqual({
      "https://clerk.capy.ai": { capy: true },
    });
  });

  it("merges into existing profile preferences without dropping other keys", () => {
    const profileDir = path.join(tmpRoot, "seed-profile-merge");
    fs.mkdirSync(path.join(profileDir, "Default"), { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, "Default", "Preferences"),
      JSON.stringify({
        browser: { has_seen_welcome_page: true },
        protocol_handler: { allowed_origin_protocol_pairs: { "https://example.com": { mailto: true } } },
      })
    );
    expect(mod.seedCapyLoginProfilePrefs(profileDir)).toBe(true);
    const prefs = JSON.parse(fs.readFileSync(path.join(profileDir, "Default", "Preferences"), "utf8"));
    expect(prefs.browser.has_seen_welcome_page).toBe(true);
    expect(prefs.protocol_handler.allowed_origin_protocol_pairs).toEqual({
      "https://example.com": { mailto: true },
      "https://clerk.capy.ai": { capy: true },
    });
  });
});

describe("openCapyLoginWindow", () => {
  it("spawns the browser detached with the login URL and seeds the profile prefs", () => {
    const calls = [];
    const spawnFn = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      return { unref() {}, on() {}, kill() {} };
    };
    const profileDir = path.join(tmpRoot, "profile");
    const result = mod.openCapyLoginWindow("https://accounts.google.com/x", {
      profileDir,
      env: { DISPLAY: ":0", PATH: "/usr/bin" },
      findBrowser: () => ({ name: "brave-browser", path: "/usr/bin/brave-browser" }),
      spawnFn,
    });
    expect(result.opened).toBe(true);
    expect(result.browser).toBe("brave-browser");
    expect(calls).toHaveLength(1);
    expect(calls[0].bin).toBe("/usr/bin/brave-browser");
    expect(calls[0].args).toContain(`--user-data-dir=${profileDir}`);
    expect(calls[0].args).toContain("--app=https://accounts.google.com/x");
    expect(calls[0].args.some((arg) => arg.startsWith("--remote-debugging"))).toBe(false);
    expect(calls[0].opts.detached).toBe(true);
    const prefs = JSON.parse(fs.readFileSync(path.join(profileDir, "Default", "Preferences"), "utf8"));
    expect(prefs.protocol_handler.allowed_origin_protocol_pairs["https://clerk.capy.ai"].capy).toBe(true);
    result.handle.close();
  });

  it("closes the previous login window before opening a new one", () => {
    let closed = 0;
    const spawnFn = () => ({ unref() {}, on() {}, kill() { closed += 1; } });
    const opts = {
      profileDir: path.join(tmpRoot, "profile-close"),
      env: { DISPLAY: ":0" },
      findBrowser: () => ({ name: "brave-browser", path: "/usr/bin/brave-browser" }),
      spawnFn,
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
