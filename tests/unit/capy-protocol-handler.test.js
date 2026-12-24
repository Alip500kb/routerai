import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let mod;
let tmpRoot;

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-capy-handler-"));
  process.env.DATA_DIR = path.join(tmpRoot, "data");
  mod = await import("../../src/lib/oauth/services/capyProtocolHandler.js");
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("parseDesktopExec", () => {
  it("replaces URL field codes with the deep link argument", () => {
    expect(mod.parseDesktopExec("/home/u/.local/share/capy/protocols/capy %U")).toBe(
      '/home/u/.local/share/capy/protocols/capy "$1"'
    );
    expect(mod.parseDesktopExec("/usr/bin/app --flag %u")).toBe('/usr/bin/app --flag "$1"');
  });

  it("appends the deep link when the Exec line has no field code", () => {
    expect(mod.parseDesktopExec("/usr/bin/app --open")).toBe('/usr/bin/app --open "$1"');
  });

  it("returns null for empty input", () => {
    expect(mod.parseDesktopExec("")).toBeNull();
    expect(mod.parseDesktopExec(null)).toBeNull();
  });
});

describe("buildCapyHandlerScript", () => {
  it("relays OAuth callbacks to the xrouter callback route on the configured port", () => {
    const script = mod.buildCapyHandlerScript({ port: 20128 });
    expect(script).toContain("http://127.0.0.1:20128/api/oauth/capy/callback");
    expect(script).toContain("capy://app|capy://app/*");
    expect(script).toContain("*__clerk_status*|*rotating_token_nonce*");
    expect(script).toContain("-sS -m 20 -o /dev/null");
    expect(script).toContain('x-9r-cli-token: $TOKEN');
  });

  it("reads the CLI token from the token file", () => {
    const script = mod.buildCapyHandlerScript({ port: 20128, tokenFile: "/home/u/.xrouter/capy-url-handler.token" });
    expect(script).toContain("TOKEN_FILE='/home/u/.xrouter/capy-url-handler.token'");
    expect(script).toContain('TOKEN=$(cat "$TOKEN_FILE" 2>/dev/null)');
  });

  it("forwards non-OAuth deep links to the previous handler", () => {
    const script = mod.buildCapyHandlerScript({
      port: 3000,
      previousExec: '/home/u/.local/share/capy/protocols/capy "$1"',
    });
    expect(script).toContain("http://127.0.0.1:3000/api/oauth/capy/callback");
    expect(script).toContain(`prev='/home/u/.local/share/capy/protocols/capy "$1"'`);
    expect(script).toContain('exec sh -c "$prev" xrouter-capy-handler "$url"');
  });

  it("escapes single quotes in the previous handler command", () => {
    const script = mod.buildCapyHandlerScript({ previousExec: `/usr/bin/it's "$1"` });
    expect(script).toContain(`prev='/usr/bin/it'\\''s "$1"'`);
  });
});

describe("generated handler script", () => {
  it("relays OAuth callbacks to the callback route and forwards other links", async () => {
    const hits = [];
    const tokens = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url);
      tokens.push(req.headers["x-9r-cli-token"]);
      res.end("ok");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const scriptPath = path.join(tmpRoot, "handler.sh");
    const tokenFile = path.join(tmpRoot, "handler.token");
    fs.writeFileSync(tokenFile, "cli-token-123", { mode: 0o600 });
    fs.writeFileSync(
      scriptPath,
      mod.buildCapyHandlerScript({ port, previousExec: '/bin/echo PREV "$1"', tokenFile }),
      { mode: 0o755 }
    );
    try {
      const relayed = await execFileAsync(scriptPath, [
        "capy://app/?__clerk_status=complete&rotating_token_nonce=abc123",
      ]);
      expect(relayed.stdout).toBe("");
      expect(hits).toEqual(["/api/oauth/capy/callback?__clerk_status=complete&rotating_token_nonce=abc123"]);
      expect(tokens).toEqual(["cli-token-123"]);

      const forwarded = await execFileAsync(scriptPath, ["capy://app/some/deep/link"]);
      expect(forwarded.stdout.trim()).toBe("PREV capy://app/some/deep/link");
      expect(hits).toHaveLength(1);
    } finally {
      server.close();
    }
  });
});

describe("ensureCapyProtocolHandler", () => {
  it("registers the handler and preserves the previous desktop handler", () => {
    const home = path.join(tmpRoot, "home");
    const apps = path.join(home, ".local", "share", "applications");
    fs.mkdirSync(apps, { recursive: true });
    fs.writeFileSync(
      path.join(apps, "ai.capy.desktop.url-handler.desktop"),
      "[Desktop Entry]\nType=Application\nName=Capy\nExec=/opt/capy/capy %U\nMimeType=x-scheme-handler/capy;\n"
    );
    let current = "ai.capy.desktop.url-handler.desktop";
    const run = (args) => {
      if (args[0] === "query") return current;
      if (args[0] === "default") {
        current = args[1];
        return "";
      }
      return "";
    };

    const result = mod.ensureCapyProtocolHandler({ port: 20128, token: "cli-token-abc", platform: "linux", homeDir: home, run });
    expect(result.registered).toBe(true);
    expect(result.previousHandler).toBe('/opt/capy/capy "$1"');

    const tokenFile = path.join(tmpRoot, "data", "capy-url-handler.token");
    expect(fs.readFileSync(tokenFile, "utf8")).toBe("cli-token-abc");
    expect(fs.statSync(tokenFile).mode & 0o077).toBe(0);

    const scriptPath = path.join(home, ".xrouter", "bin", "capy-url-handler");
    const script = fs.readFileSync(scriptPath, "utf8");
    expect(script).toContain("http://127.0.0.1:20128/api/oauth/capy/callback");
    expect(script).toContain(`prev='/opt/capy/capy "$1"'`);
    expect(script).toContain(`TOKEN_FILE='${tokenFile}'`);
    expect(fs.statSync(scriptPath).mode & 0o111).toBeTruthy();

    const desktop = fs.readFileSync(path.join(apps, mod.CAPY_HANDLER_DESKTOP_ID), "utf8");
    expect(desktop).toContain(`Exec=${scriptPath} %u`);
    expect(desktop).toContain("MimeType=x-scheme-handler/capy;");

    const state = JSON.parse(fs.readFileSync(path.join(tmpRoot, "data", "capy-url-handler.json"), "utf8"));
    expect(state.previousDesktopId).toBe("ai.capy.desktop.url-handler.desktop");
    expect(state.previousExec).toBe('/opt/capy/capy "$1"');
  });

  it("keeps the stored previous handler when xrouter is already the default", () => {
    const home = path.join(tmpRoot, "home");
    const run = (args) => (args[0] === "query" ? mod.CAPY_HANDLER_DESKTOP_ID : "");
    const result = mod.ensureCapyProtocolHandler({ port: 20129, platform: "linux", homeDir: home, run });
    expect(result.registered).toBe(true);
    expect(result.previousHandler).toBe('/opt/capy/capy "$1"');
    const script = fs.readFileSync(path.join(home, ".xrouter", "bin", "capy-url-handler"), "utf8");
    expect(script).toContain("http://127.0.0.1:20129/api/oauth/capy/callback");
  });

  it("skips registration on non-Linux platforms", () => {
    const result = mod.ensureCapyProtocolHandler({ platform: "darwin", homeDir: tmpRoot, run: () => "" });
    expect(result).toEqual({ registered: false, reason: "unsupported-platform" });
  });

  it("reports when xdg-mime is unavailable", () => {
    const result = mod.ensureCapyProtocolHandler({
      platform: "linux",
      homeDir: tmpRoot,
      run: () => {
        throw new Error("ENOENT");
      },
    });
    expect(result).toEqual({ registered: false, reason: "xdg-mime-unavailable" });
  });
});
