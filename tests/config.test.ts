import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  COOKIE_VALUE_RE,
  ENV_COMMUNITY,
  ENV_CONFIG,
  ENV_COOKIE,
  ENV_SERVER,
  ENV_TOKEN,
  ENV_UNLOCK_KEY,
  MAX_CONFIG_BYTES,
  configPermWarning,
  hasEnvCredentials,
  hasSavedCredentials,
  inspectConfigFile,
  isNonLoopbackHttp,
  isSafeCookieValue,
  isSafeHeaderValue,
  isWithinServerScope,
  loadConfig,
  normalizeServerUrl,
  parseCookiePair,
  resolveCommunity,
  resolveConfigPath,
  resolveServer,
  resolveSession,
  sameServerOrigin,
  sameServerScope,
  saveConfig,
  serverOrigin,
  withoutSessionFields,
} from "../src/config.js";
import { CliError, EXIT_AUTH, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-config-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("URL validation and origin helpers", () => {
  it("normalizes valid http(s) URLs and keeps deliberate base paths", () => {
    expect(normalizeServerUrl("https://board.example.com/")).toBe("https://board.example.com");
    expect(normalizeServerUrl("https://board.example.com/sub/path///")).toBe("https://board.example.com/sub/path");
    expect(normalizeServerUrl("http://127.0.0.1:3000/")).toBe("http://127.0.0.1:3000");
    expect(normalizeServerUrl("http://[::1]:8080/")).toBe("http://[::1]:8080");
  });

  it("rejects empty, credentialed, query/fragment, control-char, non-http, and invalid-port URLs", () => {
    expect(() => normalizeServerUrl("")).toThrow(CliError);
    try {
      normalizeServerUrl("   ");
    } catch (err) {
      expect((err as CliError).exitCode).toBe(EXIT_AUTH);
    }
    for (const bad of [
      "https://user:secret@board.example.com",
      "https://board.example.com?a=1",
      "https://board.example.com#frag",
      "ftp://board.example.com",
      "https:///board.example.com",
      "http://board.example.com:0",
      "https://board.example.com/\nheader",
      "not-a-url",
    ]) {
      try {
        normalizeServerUrl(bad);
        expect.unreachable(`expected ${bad} to fail`);
      } catch (err) {
        expect(err).toBeInstanceOf(CliError);
        expect((err as CliError).exitCode).toBe(EXIT_VALIDATION);
        expect((err as CliError).message).not.toContain("secret");
      }
    }
  });

  it("compares exact origins and detects non-loopback cleartext HTTP", () => {
    expect(serverOrigin("https://BOARD.example.com/a")).toEqual(["https", "board.example.com", 443]);
    expect(serverOrigin("http://localhost/x")).toEqual(["http", "localhost", 80]);
    expect(serverOrigin("ftp://example.com")).toBeNull();
    expect(serverOrigin("bad")).toBeNull();

    expect(sameServerOrigin("https://board.example.com:443/a", "https://BOARD.example.com/b")).toBe(true);
    expect(sameServerOrigin("https://board.example.com", "http://board.example.com")).toBe(false);
    expect(sameServerOrigin("https://board.example.com:8443", "https://board.example.com")).toBe(false);

    expect(sameServerScope("https://board.example.com:443/app/", "https://BOARD.example.com/app")).toBe(true);
    expect(sameServerScope("https://board.example.com/", "https://board.example.com")).toBe(true);
    expect(sameServerScope("https://board.example.com/app", "https://board.example.com/other")).toBe(false);
    expect(sameServerScope("https://board.example.com/app", "https://board.example.com/app/sub")).toBe(false);
    expect(sameServerScope("https://board.example.com/app", "http://board.example.com/app")).toBe(false);
    expect(sameServerScope("bad", "https://board.example.com")).toBe(false);

    expect(isWithinServerScope("https://board.example.com:443/app/", "https://board.example.com/app")).toBe(true);
    expect(isWithinServerScope("https://board.example.com/app/sub", "https://board.example.com/app")).toBe(true);
    expect(isWithinServerScope("https://board.example.com/other", "https://board.example.com/app")).toBe(false);
    expect(isWithinServerScope("https://board.example.com/app2", "https://board.example.com/app")).toBe(false);
    expect(isWithinServerScope("https://board.example.com", "https://board.example.com/app")).toBe(false);
    expect(isWithinServerScope("https://board.example.com/any/path", "https://board.example.com")).toBe(true);
    expect(isWithinServerScope("https://board.example.com/any/path", "https://board.example.com/")).toBe(true);
    expect(isWithinServerScope("http://board.example.com/app", "https://board.example.com/app")).toBe(false);

    expect(isNonLoopbackHttp("http://board.example.com")).toBe(true);
    expect(isNonLoopbackHttp("https://board.example.com")).toBe(false);
    expect(isNonLoopbackHttp("http://127.0.0.1:3000")).toBe(false);
    expect(isNonLoopbackHttp("http://localhost:3000")).toBe(false);
    expect(isNonLoopbackHttp("http://[::1]:3000")).toBe(false);
    expect(isNonLoopbackHttp("not-a-url")).toBe(false);
  });

  it("redacts credentials and query/fragment tokens in linear time even with control chars", () => {
    const scheme = "https:";
    for (const bad of [
      `${scheme}//user:topsecret@board.example.com/\n?token=querysecret#fragsecret`,
      `${scheme}//user:sec?ret@board.example.com/\n`,
      `${scheme}//board.example.com/path\n?token=querysecret#fragsecret`,
      `${scheme}//user:topsecret\n@board.example.com/path`,
      `user:topsecret@board.example.com\n/path?token=querysecret`,
    ]) {
      try {
        normalizeServerUrl(bad);
        expect.unreachable(`expected ${bad} to fail`);
      } catch (err) {
        expect(err).toBeInstanceOf(CliError);
        expect((err as CliError).exitCode).toBe(EXIT_VALIDATION);
        expect((err as CliError).message).not.toContain("topsecret");
        expect((err as CliError).message).not.toContain("sec?ret");
        expect((err as CliError).message).not.toContain("querysecret");
        expect((err as CliError).message).not.toContain("fragsecret");
      }
    }

    // Linear-time guard against pathological slash repetition (previously O(N^3) ReDoS)
    const start = performance.now();
    const pathological = `${"a/".repeat(25_000)}\nbad`;
    expect(() => normalizeServerUrl(pathological)).toThrow(CliError);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe("resolveConfigPath, loadConfig, saveConfig, and permissions", () => {
  it("resolves config path across CLI flag, env var, XDG, and Windows APPDATA", () => {
    const tildeCustom = ["~", "custom.json"].join("/");
    const tildeEnv = ["~", "env.json"].join("/");
    expect(resolveConfigPath(tildeCustom, { env: {}, home: "/tmp/h", platform: "linux" })).toBe(join("/tmp/h", "custom.json"));
    expect(resolveConfigPath("   ", { env: { [ENV_CONFIG]: tildeEnv }, home: "/tmp/h", platform: "linux" })).toBe(
      join("/tmp/h", "env.json"),
    );
    expect(resolveConfigPath(`  ${tildeCustom}  `, { env: {}, home: "/tmp/h", platform: "linux" })).toBe(
      join("/tmp/h", "custom.json"),
    );
    expect(resolveConfigPath("~", { env: {}, home: "/tmp/h", platform: "linux" })).toBe("/tmp/h");
    expect(resolveConfigPath(undefined, { env: { [ENV_CONFIG]: tildeEnv }, home: "/tmp/h", platform: "linux" })).toBe(
      join("/tmp/h", "env.json"),
    );
    expect(resolveConfigPath(undefined, { env: { XDG_CONFIG_HOME: "/tmp/xdg" }, home: "/tmp/h", platform: "linux" })).toBe(
      join("/tmp/xdg", "soltask", "config.json"),
    );
    expect(resolveConfigPath(undefined, { env: {}, home: "/tmp/h", platform: "linux" })).toBe(
      join("/tmp/h", ".config", "soltask", "config.json"),
    );
    expect(resolveConfigPath(undefined, { env: { APPDATA: "C:\\AppData" }, home: "C:\\H", platform: "win32" })).toBe(
      join("C:\\AppData", "soltask", "config.json"),
    );
  });

  it("saves atomically with 0600 mode, strips nsec/password, and loads cleanly", () => {
    const dir = tempDir();
    const cfgPath = join(dir, "cfg", "config.json");
    expect(loadConfig(cfgPath)).toEqual({});

    saveConfig(cfgPath, {
      server: "https://board.example.com",
      cookie_name: "task_board_session_3000",
      cookie_value: "sid_123",
      unlock: "u".repeat(43),
      nsec: "should-never-persist",
      password: "should-never-persist",
    });

    const raw = readFileSync(cfgPath, "utf8");
    expect(raw).not.toContain("should-never-persist");
    expect(raw).not.toContain("nsec");
    expect(loadConfig(cfgPath)).toMatchObject({
      server: "https://board.example.com",
      cookie_name: "task_board_session_3000",
      cookie_value: "sid_123",
    });

    if (process.platform !== "win32") {
      expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "cfg")).mode & 0o777).toBe(0o700);
      expect(configPermWarning(cfgPath, "linux")).toBeNull();
      chmodSync(cfgPath, 0o644);
      expect(configPermWarning(cfgPath, "linux")).toContain("chmod 600");
    }
    expect(inspectConfigFile(cfgPath, "win32").ok).toBe(true);
    expect(configPermWarning(cfgPath, "win32")).toContain("Windows ACLs");
  });

  it("refuses symlinked config files, symlinked parent directories, directories, and non-object JSON", () => {
    const dir = tempDir();
    const target = join(dir, "real.json");
    writeFileSync(target, "{}");

    const symFile = join(dir, "link.json");
    symlinkSync(target, symFile);
    expect(() => loadConfig(symFile)).toThrow(/symbolic link/);
    expect(() => saveConfig(symFile, {})).toThrow(/symbolic link/);
    expect(inspectConfigFile(symFile).ok).toBe(false);

    const realDir = join(dir, "real-dir");
    mkdirSync(realDir);
    const symDir = join(dir, "sym-dir");
    symlinkSync(realDir, symDir);
    const insideSymDir = join(symDir, "config.json");
    expect(() => loadConfig(insideSymDir)).toThrow(/symbolic link/);
    expect(() => saveConfig(insideSymDir, {})).toThrow(/symbolic link/);
    expect(inspectConfigFile(insideSymDir).ok).toBe(false);

    const dirAsFile = join(dir, "dir-as-file");
    mkdirSync(dirAsFile);
    expect(() => loadConfig(dirAsFile)).toThrow(/not a regular file/);
    expect(inspectConfigFile(dirAsFile).ok).toBe(false);

    const arrayJson = join(dir, "array.json");
    writeFileSync(arrayJson, "[]");
    expect(() => loadConfig(arrayJson)).toThrow(/JSON object/);

    const emptyFile = join(dir, "empty.json");
    writeFileSync(emptyFile, "\uFEFF   ");
    expect(loadConfig(emptyFile)).toEqual({});
  });

  it("caps loadConfig file reads at MAX_CONFIG_BYTES (1 MiB) and flags group/other-writable parent dirs on POSIX", () => {
    expect(MAX_CONFIG_BYTES).toBe(1024 * 1024);
    const dir = tempDir();
    const hugeFile = join(dir, "huge.json");
    writeFileSync(hugeFile, `{"pad":"${"x".repeat(MAX_CONFIG_BYTES + 16)}"}`);
    try {
      loadConfig(hugeFile);
      expect.unreachable("expected oversized config to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(EXIT_RUNTIME);
      expect((err as CliError).message).toContain(String(MAX_CONFIG_BYTES));
    }

    if (process.platform !== "win32") {
      const looseDir = join(dir, "loose-dir");
      mkdirSync(looseDir, { mode: 0o777 });
      chmodSync(looseDir, 0o775);
      const cfgInLooseDir = join(looseDir, "config.json");
      writeFileSync(cfgInLooseDir, "{}\n");
      chmodSync(cfgInLooseDir, 0o600);

      const check = inspectConfigFile(cfgInLooseDir, "linux");
      expect(check.ok).toBe(false);
      expect(check.problem).toBe("permissions");
      expect(check.detail).toContain("chmod 700");

      const warning = configPermWarning(cfgInLooseDir, "linux");
      expect(warning).toContain("chmod 700");
      expect(warning).not.toContain("chmod 600");

      // Non-writable group/other dir (0o755) with 0o600 file stays ok
      chmodSync(looseDir, 0o755);
      expect(inspectConfigFile(cfgInLooseDir, "linux").ok).toBe(true);

      // Symlinked ancestor directory (e.g. ~/.config -> dotfiles or Fedora /home -> /var/home) is ALLOWED when
      // realpath target has safe permissions and matching UID, and FLAGGED when target permissions or UID fail!
      const realAncestor = join(dir, "real-xdg");
      const realSoltask = join(realAncestor, "soltask");
      mkdirSync(realSoltask, { recursive: true, mode: 0o700 });
      chmodSync(realSoltask, 0o700);
      const cfgThroughAncestor = join(dir, "xdg-link", "soltask", "config.json");
      symlinkSync(realAncestor, join(dir, "xdg-link"));
      saveConfig(cfgThroughAncestor, { server: "https://board.example.com" });
      expect(loadConfig(cfgThroughAncestor)).toEqual({ server: "https://board.example.com" });
      expect(inspectConfigFile(cfgThroughAncestor, "linux").ok).toBe(true);

      // World/group-writable resolved target directory is caught via realpathSync
      chmodSync(realSoltask, 0o775);
      const badTargetPerms = inspectConfigFile(cfgThroughAncestor, "linux");
      expect(badTargetPerms.ok).toBe(false);
      expect(badTargetPerms.problem).toBe("permissions");
      chmodSync(realSoltask, 0o700);

      // Mismatched owner UID on resolved target directory is caught via realpathSync
      const uidMismatch = inspectConfigFile(cfgThroughAncestor, "linux", -1);
      expect(uidMismatch.ok).toBe(false);
      expect(uidMismatch.problem).toBe("unsafe");
      expect(uidMismatch.detail).toContain("owned by");
    }

    // saveConfig safely drops own "__proto__" keys without prototype mutation
    const protoPath = join(dir, "proto", "config.json");
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"server":"https://board.example.com"}') as Record<string, unknown>;
    saveConfig(protoPath, protoPayload);
    const savedProtoRaw = readFileSync(protoPath, "utf8");
    expect(savedProtoRaw).not.toContain("__proto__");
    expect(savedProtoRaw).not.toContain("polluted");
    expect(loadConfig(protoPath)).toEqual({ server: "https://board.example.com" });
  });

  it("clears session keys cleanly without dropping server or community defaults", () => {
    const { config, removed } = withoutSessionFields({
      server: "https://board.example.com",
      community: "team",
      cookie_name: "task_board_session_3000",
      cookie_value: "sid",
      unlock: "u".repeat(43),
      pubkey: "a".repeat(64),
      saved_at: "2026-01-01T00:00:00Z",
    });
    expect(removed).toBe(true);
    expect(config).toEqual({ server: "https://board.example.com", community: "team" });
    expect(withoutSessionFields(config).removed).toBe(false);
  });
});

describe("resolveServer, resolveCommunity, and resolveSession", () => {
  it("resolves server and community precedence", () => {
    const cfg = { server: "https://saved.example.com", community: "ops" };
    expect(resolveServer("https://flag.example.com/", cfg, { [ENV_SERVER]: "https://env.example.com" })).toBe("https://flag.example.com");
    expect(resolveServer(undefined, cfg, { [ENV_SERVER]: "https://env.example.com/" })).toBe("https://env.example.com");
    expect(resolveServer(undefined, cfg, {})).toBe("https://saved.example.com");

    expect(resolveCommunity("flag-c", cfg, { [ENV_COMMUNITY]: "env-c" })).toBe("flag-c");
    expect(resolveCommunity(undefined, cfg, { [ENV_COMMUNITY]: "env-c" })).toBe("env-c");
    expect(resolveCommunity(undefined, cfg, {})).toBe("ops");
  });

  it("enforces origin binding on saved sessions and supports env cookie/bearer overrides", () => {
    expect(parseCookiePair("task_board_session_3000=abc123; Path=/")).toEqual({
      name: "task_board_session_3000",
      value: "abc123",
    });
    expect(parseCookiePair("invalid")).toBeNull();
    expect(parseCookiePair("bad name=abc")).toBeNull();
    expect(parseCookiePair("empty=")).toBeNull();

    const savedCfg = {
      server: "https://board.example.com/app",
      cookie_name: "task_board_session_3000",
      cookie_value: "sid_saved",
      unlock: "u".repeat(43),
    };
    expect(hasSavedCredentials(savedCfg)).toBe(true);
    expect(hasSavedCredentials({})).toBe(false);

    // Same origin + matching or nested base path -> uses saved cookie session.
    expect(resolveSession(savedCfg, "https://board.example.com:443/app/", {})).toEqual({
      mode: "cookie",
      source: "config",
      cookieName: "task_board_session_3000",
      cookieValue: "sid_saved",
      unlock: "u".repeat(43),
    });
    expect(resolveSession(savedCfg, "https://board.example.com:443/app/sub", {})).toEqual({
      mode: "cookie",
      source: "config",
      cookieName: "task_board_session_3000",
      cookieValue: "sid_saved",
      unlock: "u".repeat(43),
    });

    // Sibling base path or prefix collision on same origin -> refuses saved credentials!
    expect(resolveSession(savedCfg, "https://board.example.com:443/other", {})).toBeNull();
    expect(resolveSession(savedCfg, "https://board.example.com:443/app2", {})).toBeNull();
    expect(resolveSession(savedCfg, "https://board.example.com", {})).toBeNull();

    // Root-scoped saved server matches any subpath on the same origin.
    const rootSavedCfg = { ...savedCfg, server: "https://board.example.com" };
    expect(resolveSession(rootSavedCfg, "https://board.example.com/nested/path", {})).toEqual({
      mode: "cookie",
      source: "config",
      cookieName: "task_board_session_3000",
      cookieValue: "sid_saved",
      unlock: "u".repeat(43),
    });

    // Different origin -> refuses saved credentials!
    expect(resolveSession(savedCfg, "https://other.example.com", {})).toBeNull();
    expect(resolveSession(savedCfg, "http://board.example.com", {})).toBeNull();
    expect(resolveSession(savedCfg, "not-a-url", {})).toBeNull();

    // Env cookie + unlock overrides saved config even for a different origin.
    const cookieEnv = { [ENV_COOKIE]: "task_board_session_4000=sid_env", [ENV_UNLOCK_KEY]: "k".repeat(43) };
    expect(hasEnvCredentials(cookieEnv)).toBe(true);
    expect(resolveSession(savedCfg, "https://other.example.com", cookieEnv)).toEqual({
      mode: "cookie",
      source: "env",
      cookieName: "task_board_session_4000",
      cookieValue: "sid_env",
      unlock: "k".repeat(43),
    });

    // Incomplete cookie env without unlock does NOT silently fall back to saved credentials.
    expect(resolveSession(savedCfg, "https://board.example.com", { [ENV_COOKIE]: "a=b" })).toBeNull();

    // Env bearer token works and overrides saved config.
    expect(resolveSession(savedCfg, "https://other.example.com", { [ENV_TOKEN]: "tok_example123" })).toEqual({
      mode: "bearer",
      source: "env",
      token: "tok_example123",
    });

    // Saved bearer token works for matching origin.
    const bearerCfg = { server: "https://board.example.com", token: "tok_example123" };
    expect(resolveSession(bearerCfg, "https://board.example.com", {})).toEqual({
      mode: "bearer",
      source: "config",
      token: "tok_example123",
    });
  });

  it("validates HTTP header values and RFC 9110 cookie names without ever echoing secrets", () => {
    expect(isSafeHeaderValue("valid_token-123.+/=")).toBe(true);
    expect(isSafeHeaderValue("with internal space")).toBe(true);
    expect(isSafeHeaderValue("")).toBe(false);
    expect(isSafeHeaderValue("   ")).toBe(false);
    expect(isSafeHeaderValue(" leading")).toBe(false);
    expect(isSafeHeaderValue("trailing ")).toBe(false);
    expect(isSafeHeaderValue("bad\r\nInject: 1")).toBe(false);
    expect(isSafeHeaderValue("bad\n")).toBe(false);
    expect(isSafeHeaderValue("bad\0null")).toBe(false);
    expect(isSafeHeaderValue("bad\ttab")).toBe(false);
    expect(isSafeHeaderValue("bad\x7fdel")).toBe(false);
    expect(isSafeHeaderValue("bad\u00e9nonascii")).toBe(false);

    expect(COOKIE_VALUE_RE.test("valid_token-123.+/=")).toBe(true);
    expect(isSafeCookieValue("valid_token-123.+/=")).toBe(true);
    expect(isSafeCookieValue('"quoted_token-123"')).toBe(true);
    expect(isSafeCookieValue('""')).toBe(false);
    expect(isSafeCookieValue("")).toBe(false);
    expect(isSafeCookieValue("legit; injected=evil")).toBe(false);
    expect(isSafeCookieValue("has space")).toBe(false);
    expect(isSafeCookieValue("has,comma")).toBe(false);
    expect(isSafeCookieValue('has"quote')).toBe(false);
    expect(isSafeCookieValue("has\\slash")).toBe(false);

    expect(parseCookiePair('sid="quoted_val"; Path=/')).toEqual({ name: "sid", value: '"quoted_val"' });
    expect(parseCookiePair("sid=has space; Path=/")).toBeNull();
    expect(parseCookiePair("sid=has,comma; Path=/")).toBeNull();
    expect(parseCookiePair("sid=has\\slash; Path=/")).toBeNull();
    expect(parseCookiePair("bad(name)=val")).toBeNull();
    expect(parseCookiePair("bad:name=val")).toBeNull();
    expect(parseCookiePair("sid=val\r\nEvil: 1")).toBeNull();
    expect(parseCookiePair("sid=val\n")).toBeNull();
    expect(parseCookiePair("sid=val\0")).toBeNull();
    expect(parseCookiePair("sid=val\u00e9")).toBeNull();

    const secret = "SUPER_SECRET_CRED_999";
    const expectAuthNoEcho = (fn: () => unknown, expectedField: string): void => {
      try {
        fn();
        expect.unreachable(`expected ${expectedField} validation to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(CliError);
        expect((err as CliError).exitCode).toBe(EXIT_AUTH);
        expect((err as CliError).message).toContain(expectedField);
        expect((err as CliError).message).not.toContain(secret);
      }
    };

    const url = "https://board.example.com";
    expectAuthNoEcho(
      () => resolveSession({}, url, { [ENV_COOKIE]: `sid=${secret}\r\nX: 1`, [ENV_UNLOCK_KEY]: "u".repeat(43) }),
      ENV_COOKIE,
    );
    expectAuthNoEcho(
      () => resolveSession({}, url, { [ENV_COOKIE]: `bad(name)=${secret}`, [ENV_UNLOCK_KEY]: "u".repeat(43) }),
      ENV_COOKIE,
    );
    expectAuthNoEcho(
      () => resolveSession({}, url, { [ENV_COOKIE]: "sid=ok", [ENV_UNLOCK_KEY]: `${secret}\n` }),
      ENV_UNLOCK_KEY,
    );
    expectAuthNoEcho(
      () => resolveSession({}, url, { [ENV_TOKEN]: `${secret}\r\nInjected: 1` }),
      ENV_TOKEN,
    );
    expectAuthNoEcho(
      () => resolveSession({}, url, { [ENV_TOKEN]: `${secret}\0` }),
      ENV_TOKEN,
    );
    expectAuthNoEcho(
      () =>
        resolveSession(
          { server: url, cookie_name: `bad(${secret})`, cookie_value: "ok", unlock: "u".repeat(43) },
          url,
          {},
        ),
      "cookie_name",
    );
    expectAuthNoEcho(
      () =>
        resolveSession(
          { server: url, cookie_name: "sid", cookie_value: `${secret}\r\n`, unlock: "u".repeat(43) },
          url,
          {},
        ),
      "cookie_value",
    );
    expectAuthNoEcho(
      () =>
        resolveSession(
          { server: url, cookie_name: "sid", cookie_value: `${secret}; injected=evil`, unlock: "u".repeat(43) },
          url,
          {},
        ),
      "cookie_value",
    );
    expectAuthNoEcho(
      () =>
        resolveSession(
          { server: url, cookie_name: "sid", cookie_value: `${secret} space`, unlock: "u".repeat(43) },
          url,
          {},
        ),
      "cookie_value",
    );
    expectAuthNoEcho(
      () =>
        resolveSession(
          { server: url, cookie_name: "sid", cookie_value: "ok", unlock: `${secret}\u00e9` },
          url,
          {},
        ),
      "unlock",
    );
    expectAuthNoEcho(
      () => resolveSession({ server: url, token: `${secret}\n` }, url, {}),
      "token",
    );
  });
});
