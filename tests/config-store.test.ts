import { fork } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  clearSessionIfMatching,
  renewCookieIfMatching,
  saveSession,
  setCommunity,
  setServer,
  unsetCommunity,
  unsetServer,
  withConfigLock,
} from "../src/config-store.js";
import { CliError, EXIT_RUNTIME } from "../src/errors.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-cfgstore-"));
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

describe("ConfigStore cross-process lockfile and atomic mutations", () => {
  it("acquires and releases the lockfile cleanly on success and error, and refuses symlinked parent dirs", () => {
    const dir = tempDir();
    const cfgPath = join(dir, "soltask", "config.json");
    const lockPath = `${cfgPath}.lock`;

    const value = withConfigLock(cfgPath, () => {
      expect(existsSync(lockPath)).toBe(true);
      return 42;
    });
    expect(value).toBe(42);
    expect(existsSync(lockPath)).toBe(false);

    expect(() =>
      withConfigLock(cfgPath, () => {
        expect(existsSync(lockPath)).toBe(true);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(existsSync(lockPath)).toBe(false);

    // Refuses symlinked parent directory
    const realParent = join(dir, "real-parent");
    mkdirSync(realParent);
    const linkParent = join(dir, "link-parent");
    symlinkSync(realParent, linkParent);
    expect(() => withConfigLock(join(linkParent, "config.json"), () => undefined)).toThrow(/symbolic link/);
  });

  it("reclaims stale locks (age-expired or local dead PID) and times out cleanly on live contention", () => {
    const dir = tempDir();
    const cfgPath = join(dir, "soltask", "config.json");
    mkdirSync(join(dir, "soltask"), { recursive: true });
    const lockPath = `${cfgPath}.lock`;

    // 1. Age-expired stale lock owned by a live PID is reclaimed cleanly
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: hostname(), createdAt: Date.now() - 60_000 }));
    const afterStale = withConfigLock(cfgPath, () => "reclaimed-age", { staleMs: 500, timeoutMs: 300 });
    expect(afterStale).toBe("reclaimed-age");
    expect(existsSync(lockPath)).toBe(false);

    // 2. Fresh lock held by a local dead PID is reclaimed immediately
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, host: hostname(), createdAt: Date.now() }));
    const afterDead = withConfigLock(cfgPath, () => "reclaimed-dead", { staleMs: 60_000, timeoutMs: 300 });
    expect(afterDead).toBe("reclaimed-dead");
    expect(existsSync(lockPath)).toBe(false);

    // 3. Fresh lock held by current live PID times out cleanly with CliError EXIT_RUNTIME
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: hostname(), createdAt: Date.now() }));
    try {
      withConfigLock(cfgPath, () => "unreachable", { staleMs: 60_000, timeoutMs: 80 });
      expect.unreachable("should time out on live lock");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(EXIT_RUNTIME);
      expect((err as CliError).message).toContain("lock");
    }
    rmSync(lockPath, { force: true });
  });

  it("serializes setServer, unsetServer, setCommunity, unsetCommunity, saveSession, and clearSessionIfMatching", () => {
    const dir = tempDir();
    const cfgPath = join(dir, "soltask", "config.json");

    // Save initial session
    const saved = saveSession(cfgPath, {
      serverUrl: "https://board.example.com/app",
      cookieName: "task_board_session",
      cookieValue: "sid_1",
      unlock: "u".repeat(43),
      pubkey: "a".repeat(64),
      profile: { name: "User", picture: null },
      communities: [{ id: "team", role: "owner", relay: "wss://relay.example.com/team" }],
      requestedCommunity: "team",
      issuedAtMs: 1_000,
    });
    expect(saved.community).toBe("team");
    expect(loadConfig(cfgPath)).toMatchObject({
      server: "https://board.example.com/app",
      cookie_value: "sid_1",
      cookie_issued_at: 1_000,
      community: "team",
    });

    // setCommunity preserves session and returns offline unknown-community info when outside saved communities
    const setKnown = setCommunity(cfgPath, "team");
    expect(setKnown.unknownCommunity).toBe(false);
    const setUnknown = setCommunity(cfgPath, "ghost");
    expect(setUnknown.unknownCommunity).toBe(true);
    expect(setUnknown.knownCommunities).toEqual(["team"]);
    expect(loadConfig(cfgPath)["community"]).toBe("ghost");

    // unsetCommunity removes only community
    const unsetC = unsetCommunity(cfgPath);
    expect(unsetC).toEqual({ existed: true, previous: "ghost" });
    expect(loadConfig(cfgPath)["community"]).toBeUndefined();
    expect(loadConfig(cfgPath)["cookie_value"]).toBe("sid_1");

    // setServer with different scope clears session + community
    setCommunity(cfgPath, "team");
    const switched = setServer(cfgPath, "https://board.example.com/other");
    expect(switched.sessionCleared).toBe(true);
    expect(switched.communityCleared).toBe(true);
    expect(loadConfig(cfgPath)).toEqual({ server: "https://board.example.com/other" });

    // Re-save session and test clearSessionIfMatching mismatch vs match vs force
    saveSession(cfgPath, {
      serverUrl: "https://board.example.com/other",
      cookieName: "task_board_session",
      cookieValue: "sid_2",
      unlock: "v".repeat(43),
      pubkey: "a".repeat(64),
      profile: { name: "User", picture: null },
      communities: [],
      issuedAtMs: 2_000,
    });
    const wrongUnlock = clearSessionIfMatching(cfgPath, {
      serverUrl: "https://board.example.com/other",
      unlock: "u".repeat(43),
    });
    expect(wrongUnlock).toEqual({ cleared: false, newerSessionDetected: true });
    expect(loadConfig(cfgPath)["cookie_value"]).toBe("sid_2");

    const rightUnlock = clearSessionIfMatching(cfgPath, {
      serverUrl: "https://board.example.com/other",
      unlock: "v".repeat(43),
    });
    expect(rightUnlock).toEqual({ cleared: true, newerSessionDetected: false });
    expect(loadConfig(cfgPath)).toEqual({ server: "https://board.example.com/other" });

    // unsetServer clears server + session + community
    saveSession(cfgPath, {
      serverUrl: "https://board.example.com/other",
      cookieName: "task_board_session",
      cookieValue: "sid_3",
      unlock: "w".repeat(43),
      pubkey: "a".repeat(64),
      profile: { name: "User", picture: null },
      communities: [],
      requestedCommunity: "ops",
      issuedAtMs: 3_000,
    });
    const unsetS = unsetServer(cfgPath);
    expect(unsetS).toMatchObject({
      existed: true,
      previous: "https://board.example.com/other",
      sessionCleared: true,
      communityCleared: true,
      previousCommunity: "ops",
    });
    expect(loadConfig(cfgPath)).toEqual({});
  });

  it("prevents stale delayed cookie renewals from clobbering newer rotated cookies", () => {
    const dir = tempDir();
    const cfgPath = join(dir, "soltask", "config.json");
    const unlock = "u".repeat(43);

    saveSession(cfgPath, {
      serverUrl: "https://board.example.com/app",
      cookieName: "task_board_session",
      cookieValue: "cookie_seq_0",
      unlock,
      pubkey: "a".repeat(64),
      profile: { name: "User", picture: null },
      communities: [],
      issuedAtMs: 1_000,
    });

    // Newer fast request (issuedAtMs=5_000) persists cookie_seq_5
    const fast = renewCookieIfMatching(
      cfgPath,
      { serverUrl: "https://board.example.com/app", unlock },
      { name: "task_board_session", value: "cookie_seq_5" },
      5_000,
    );
    expect(fast).not.toBeNull();
    expect(loadConfig(cfgPath)["cookie_value"]).toBe("cookie_seq_5");
    expect(loadConfig(cfgPath)["cookie_issued_at"]).toBe(5_000);

    // Earlier slow request (issuedAtMs=1_500 < 5_000) MUST NOT overwrite cookie_seq_5!
    const slow = renewCookieIfMatching(
      cfgPath,
      { serverUrl: "https://board.example.com/app", unlock },
      { name: "task_board_session", value: "cookie_seq_1" },
      1_500,
    );
    expect(slow).toBeNull();
    expect(loadConfig(cfgPath)["cookie_value"]).toBe("cookie_seq_5");

    // Wrong server scope or wrong unlock is also rejected
    expect(
      renewCookieIfMatching(
        cfgPath,
        { serverUrl: "https://board.example.com/other", unlock },
        { name: "task_board_session", value: "cookie_seq_6" },
        6_000,
      ),
    ).toBeNull();
    expect(
      renewCookieIfMatching(
        cfgPath,
        { serverUrl: "https://board.example.com/app", unlock: "x".repeat(43) },
        { name: "task_board_session", value: "cookie_seq_6" },
        6_000,
      ),
    ).toBeNull();
    expect(loadConfig(cfgPath)["cookie_value"]).toBe("cookie_seq_5");
  });

  it("serializes concurrent OS processes updating config.json without corruption or lost writes", async () => {
    const dir = tempDir();
    const cfgPath = join(dir, "soltask", "config.json");
    const unlock = "u".repeat(43);

    saveSession(cfgPath, {
      serverUrl: "https://board.example.com",
      cookieName: "task_board_session",
      cookieValue: "cookie_0",
      unlock,
      pubkey: "a".repeat(64),
      profile: { name: "User", picture: null },
      communities: [],
      issuedAtMs: 100,
    });

    // Spawn a tiny Node helper script that holds the lock briefly while another process contends
    const workerScript = join(dir, "worker.mjs");
    writeFileSync(
      workerScript,
      `
import { openSync, writeSync, closeSync, unlinkSync } from "node:fs";
const [lockPath, holdMs] = process.argv.slice(2);
const fd = openSync(lockPath, "wx", 0o600);
writeSync(fd, JSON.stringify({ pid: process.pid, host: process.env.HOST_NAME, createdAt: Date.now() }));
closeSync(fd);
process.send?.("locked");
setTimeout(() => {
  try { unlinkSync(lockPath); } catch {}
  process.exit(0);
}, Number(holdMs));
`,
    );
    if (process.platform !== "win32") {
      chmodSync(workerScript, 0o600);
    }

    const lockPath = `${cfgPath}.lock`;
    const child = fork(workerScript, [lockPath, "90"], {
      env: { ...process.env, HOST_NAME: hostname() },
      stdio: "ignore",
    });
    await new Promise<void>((resolve) => {
      child.once("message", () => resolve());
    });

    // Main process contends for lock, waits for child to release, then succeeds cleanly
    const updated = renewCookieIfMatching(
      cfgPath,
      { serverUrl: "https://board.example.com", unlock },
      { name: "task_board_session", value: "cookie_after_lock" },
      2_000,
    );
    expect(updated).not.toBeNull();
    expect(loadConfig(cfgPath)["cookie_value"]).toBe("cookie_after_lock");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  });

  it("records a random nonce, verifies lock ownership before unlinking, cleans up failed writeSync, and retries transient EPERM/EBUSY on stale unlink", () => {
    const dir = tempDir();
    const cfgPath = join(dir, "soltask", "config.json");
    mkdirSync(join(dir, "soltask"), { recursive: true });
    const lockPath = `${cfgPath}.lock`;

    // 1. Lock metadata includes a 16-hex nonce; if another process reclaimed and replaced the lock, finally MUST NOT unlink it
    withConfigLock(cfgPath, () => {
      const meta = JSON.parse(readFileSync(lockPath, "utf8")) as { nonce?: unknown };
      expect(typeof meta.nonce).toBe("string");
      expect(meta.nonce).toMatch(/^[0-9a-f]{16}$/);
      // Simulate stale reclamation by a newer owner writing a different nonce
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, host: hostname(), createdAt: Date.now(), nonce: "ffffffffffffffff" }),
      );
    });
    expect(existsSync(lockPath)).toBe(true);
    expect((JSON.parse(readFileSync(lockPath, "utf8")) as { nonce: string }).nonce).toBe("ffffffffffffffff");
    unlinkSync(lockPath);

    // 2. If writeSync fails right after openSync creates lockPath, lockPath is cleaned up instead of left orphaned
    expect(() =>
      withConfigLock(cfgPath, () => "never", {
        fsOps: {
          writeSync: () => {
            const err = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
            err.code = "ENOSPC";
            throw err;
          },
        },
      }),
    ).toThrow(/Could not acquire config lock/);
    expect(existsSync(lockPath)).toBe(false);

    // 3. Transient EPERM / EBUSY on stale-lock unlinkSync retries until deadline instead of failing immediately
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, host: hostname(), createdAt: Date.now() }));
    let unlinkAttempts = 0;
    const reclaimed = withConfigLock(cfgPath, () => "recovered-after-ebusy", {
      timeoutMs: 500,
      staleMs: 60_000,
      minBackoffMs: 5,
      maxBackoffMs: 10,
      fsOps: {
        unlinkSync: (path) => {
          unlinkAttempts += 1;
          if (unlinkAttempts === 1) {
            const err = new Error("EBUSY") as NodeJS.ErrnoException;
            err.code = "EBUSY";
            throw err;
          }
          if (unlinkAttempts === 2) {
            const err = new Error("EPERM") as NodeJS.ErrnoException;
            err.code = "EPERM";
            throw err;
          }
          unlinkSync(path);
        },
      },
    });
    expect(reclaimed).toBe("recovered-after-ebusy");
    expect(unlinkAttempts).toBeGreaterThanOrEqual(3);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("retries transient EBUSY and Windows-style EPERM on openSync until deadline and fails cleanly if persistent", () => {
    const dir = tempDir();
    const cfgPath = join(dir, "soltask", "config.json");
    mkdirSync(join(dir, "soltask"), { recursive: true });
    const lockPath = `${cfgPath}.lock`;

    // 1. Transient EBUSY + EPERM on openSync succeeds cleanly on retry
    let openAttempts = 0;
    const acquired = withConfigLock(cfgPath, () => "acquired-after-transient-open", {
      timeoutMs: 500,
      minBackoffMs: 5,
      maxBackoffMs: 10,
      retryTransientEpermOpen: true,
      fsOps: {
        openSync: (path, flags, mode) => {
          openAttempts += 1;
          if (openAttempts === 1) {
            const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
            err.code = "EBUSY";
            throw err;
          }
          if (openAttempts === 2) {
            const err = new Error("EPERM: operation not permitted") as NodeJS.ErrnoException;
            err.code = "EPERM";
            throw err;
          }
          return openSync(path, flags, mode);
        },
      },
    });
    expect(acquired).toBe("acquired-after-transient-open");
    expect(openAttempts).toBe(3);
    expect(existsSync(lockPath)).toBe(false);

    // 2. Persistent EPERM past timeoutMs retries and throws Could not acquire config lock
    let epermAttempts = 0;
    try {
      withConfigLock(cfgPath, () => "unreachable", {
        timeoutMs: 40,
        minBackoffMs: 5,
        maxBackoffMs: 10,
        retryTransientEpermOpen: true,
        fsOps: {
          openSync: () => {
            epermAttempts += 1;
            const err = new Error("EPERM: operation not permitted") as NodeJS.ErrnoException;
            err.code = "EPERM";
            throw err;
          },
        },
      });
      expect.unreachable("should throw once deadline expires on persistent EPERM");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(EXIT_RUNTIME);
      expect((err as CliError).message).toContain("Could not acquire config lock");
      expect((err as CliError).message).toContain("EPERM");
    }
    expect(epermAttempts).toBeGreaterThanOrEqual(2);

    // 3. Persistent EBUSY past timeoutMs retries and throws Could not acquire config lock
    let ebusyAttempts = 0;
    try {
      withConfigLock(cfgPath, () => "unreachable", {
        timeoutMs: 40,
        minBackoffMs: 5,
        maxBackoffMs: 10,
        fsOps: {
          openSync: () => {
            ebusyAttempts += 1;
            const err = new Error("EBUSY: resource busy") as NodeJS.ErrnoException;
            err.code = "EBUSY";
            throw err;
          },
        },
      });
      expect.unreachable("should throw once deadline expires on persistent EBUSY");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(EXIT_RUNTIME);
      expect((err as CliError).message).toContain("Could not acquire config lock");
      expect((err as CliError).message).toContain("EBUSY");
    }
    expect(ebusyAttempts).toBeGreaterThanOrEqual(2);

    // 4. With retryTransientEpermOpen: false (non-Windows default), EPERM fails immediately without retrying
    let nonRetryAttempts = 0;
    expect(() =>
      withConfigLock(cfgPath, () => "unreachable", {
        timeoutMs: 200,
        retryTransientEpermOpen: false,
        fsOps: {
          openSync: () => {
            nonRetryAttempts += 1;
            const err = new Error("EPERM: operation not permitted") as NodeJS.ErrnoException;
            err.code = "EPERM";
            throw err;
          },
        },
      }),
    ).toThrow(/Could not acquire config lock/);
    expect(nonRetryAttempts).toBe(1);
  });
});
