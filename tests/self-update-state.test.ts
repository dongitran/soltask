import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LOCK_STALE_MS,
  EMPTY_UPDATE_STATE,
  MAX_UPDATE_STATE_BYTES,
  UPDATES_DIRECTORY_NAME,
  acquireUpdateLock,
  clearFailure,
  readUpdateState,
  updateLockPath,
  updateStatePath,
  writeUpdateState,
  type UpdateState,
} from "../src/self-update/state.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-state-"));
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

describe("updateStatePath and updateLockPath", () => {
  it("derives state and lock paths from absolute and relative config paths", () => {
    expect(UPDATES_DIRECTORY_NAME).toBe("updates");
    expect(DEFAULT_LOCK_STALE_MS).toBe(10 * 60_000);
    expect(MAX_UPDATE_STATE_BYTES).toBe(64 * 1024);

    const absConfig = resolve("/opt/profile/config.json");
    const absState = updateStatePath(absConfig);
    expect(absState).toBe(join(resolve("/opt/profile"), "updates", "soltask.json"));
    expect(updateLockPath(absState)).toBe(join(resolve("/opt/profile"), "updates", "soltask.lock"));

    const relState = updateStatePath("custom/config.json", "/opt/work");
    expect(relState).toBe(join(resolve("/opt/work", "custom"), "updates", "soltask.json"));
    expect(updateLockPath("/opt/profile/updates/custom")).toBe("/opt/profile/updates/custom.lock");
  });
});

describe("readUpdateState, writeUpdateState, and clearFailure", () => {
  it("round-trips full state with 0600/0700 modes on POSIX and clears failure fields cleanly", () => {
    const root = tempDir();
    const statePath = updateStatePath(join(root, "cfg", "config.json"));
    expect(readUpdateState(statePath)).toEqual(EMPTY_UPDATE_STATE);

    const state: UpdateState = {
      version: 1,
      checkedAt: "2026-12-06T12:00:00.000Z",
      latest: "0.3.0",
      lastFailureAt: "2026-12-06T11:00:00.000Z",
      lastFailureReason: "offline",
      notifiedVersion: "0.3.0",
      notifiedAt: "2026-12-06T12:00:00.000Z",
      lastInstall: {
        version: "0.3.0",
        at: "2026-12-06T12:01:00.000Z",
        ok: false,
        reason: "permission denied",
      },
    };
    writeUpdateState(statePath, state);
    expect(readUpdateState(statePath)).toEqual(state);

    if (process.platform !== "win32") {
      expect(statSync(statePath).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, "cfg", "updates")).mode & 0o777).toBe(0o700);
    }

    const cleared = clearFailure(state);
    expect(cleared.lastFailureAt).toBeUndefined();
    expect(cleared.lastFailureReason).toBeUndefined();
    expect(cleared.latest).toBe("0.3.0");
    expect(cleared.lastInstall).toEqual(state.lastInstall);
  });

  it("handles missing, corrupt, oversized, wrong-version, and wrong-field-type files tolerantly", () => {
    const root = tempDir();
    const statePath = updateStatePath(join(root, "cfg", "config.json"));
    mkdirSync(join(root, "cfg", "updates"), { recursive: true });

    writeFileSync(statePath, "{broken");
    expect(readUpdateState(statePath)).toEqual(EMPTY_UPDATE_STATE);

    writeFileSync(statePath, JSON.stringify({ version: 2, latest: "0.3.0" }));
    expect(readUpdateState(statePath)).toEqual(EMPTY_UPDATE_STATE);

    writeFileSync(statePath, JSON.stringify([1, 2, 3]));
    expect(readUpdateState(statePath)).toEqual(EMPTY_UPDATE_STATE);

    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        checkedAt: 12345,
        latest: "0.3.0",
        lastInstall: { version: "0.3.0", at: "2026-12-06T00:00:00Z", ok: "yes" },
      }),
    );
    expect(readUpdateState(statePath)).toEqual({ version: 1, latest: "0.3.0" });

    // Oversized (> 64 KiB) returns EMPTY_UPDATE_STATE.
    writeFileSync(statePath, JSON.stringify({ version: 1, latest: "0.3.0", pad: "x".repeat(MAX_UPDATE_STATE_BYTES + 10) }));
    expect(readUpdateState(statePath)).toEqual(EMPTY_UPDATE_STATE);

    // ENOTDIR: when <configDir>/updates is a regular file, readUpdateState tolerates it instead of throwing.
    const blockerCfg = join(root, "blocker", "config.json");
    mkdirSync(join(root, "blocker"), { recursive: true });
    writeFileSync(join(root, "blocker", "updates"), "not-a-directory");
    expect(readUpdateState(updateStatePath(blockerCfg))).toEqual(EMPTY_UPDATE_STATE);
  });

  it("refuses symlinks on configDir, updatesDir, and statePath for both read and write", () => {
    const root = tempDir();
    const realDir = join(root, "real");
    mkdirSync(realDir, { recursive: true });

    // 1. Symlinked configDir
    const linkedCfgDir = join(root, "linked-cfg");
    symlinkSync(realDir, linkedCfgDir);
    const viaLinkedCfg = updateStatePath(join(linkedCfgDir, "config.json"));
    expect(() => writeUpdateState(viaLinkedCfg, { version: 1, latest: "0.3.0" })).toThrow(/symbolic link/);
    expect(readUpdateState(viaLinkedCfg)).toEqual(EMPTY_UPDATE_STATE);

    // 2. Symlinked updatesDir
    const cfgDir = join(root, "cfg2");
    mkdirSync(cfgDir, { recursive: true });
    symlinkSync(realDir, join(cfgDir, "updates"));
    const viaLinkedUpdates = updateStatePath(join(cfgDir, "config.json"));
    expect(() => writeUpdateState(viaLinkedUpdates, { version: 1, latest: "0.3.0" })).toThrow(/symbolic link/);
    expect(readUpdateState(viaLinkedUpdates)).toEqual(EMPTY_UPDATE_STATE);

    // 3. Symlinked statePath
    const cfgDir3 = join(root, "cfg3");
    mkdirSync(join(cfgDir3, "updates"), { recursive: true });
    const realState = join(realDir, "target.json");
    writeFileSync(realState, JSON.stringify({ version: 1, latest: "0.9.9" }));
    const linkedState = updateStatePath(join(cfgDir3, "config.json"));
    symlinkSync(realState, linkedState);
    expect(() => writeUpdateState(linkedState, { version: 1, latest: "0.3.0" })).toThrow(/symbolic link/);
    expect(readUpdateState(linkedState)).toEqual(EMPTY_UPDATE_STATE);
  });
});

describe("acquireUpdateLock", () => {
  it("grants exclusive lock, rejects live contention, and verifies ownership nonce on release", () => {
    const root = tempDir();
    const lockPath = updateLockPath(updateStatePath(join(root, "cfg", "config.json")));
    const now = new Date("2026-12-06T12:00:00.000Z");

    const first = acquireUpdateLock(lockPath, now, { hostname: "node-a" });
    expect(first).toBeDefined();
    expect(existsSync(lockPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(lockPath).mode & 0o777).toBe(0o600);
    }

    // Live contention returns undefined.
    expect(acquireUpdateLock(lockPath, new Date(now.getTime() + 1_000), { hostname: "node-a" })).toBeUndefined();

    // Simulate slow holder A still holding handle after holder B reclaimed stale lock.
    const later = new Date(now.getTime() + DEFAULT_LOCK_STALE_MS + 1_000);
    const second = acquireUpdateLock(lockPath, later, { hostname: "node-a" });
    expect(second).toBeDefined();
    const afterTakeover = readFileSync(lockPath, "utf8");

    // Holder A's late release MUST NOT unlink holder B's live lock!
    first!.release();
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, "utf8")).toBe(afterTakeover);

    // Holder B's release removes its own lock cleanly (and is idempotent).
    second!.release();
    expect(existsSync(lockPath)).toBe(false);
    second!.release();
  });

  it("reclaims dead local PID locks immediately, respects live EPERM PIDs, and recovers from backward clock jumps", () => {
    const root = tempDir();
    const lockPath = updateLockPath(updateStatePath(join(root, "cfg", "config.json")));
    mkdirSync(join(root, "cfg", "updates"), { recursive: true });
    const now = new Date("2026-12-06T12:00:00.000Z");

    // Dead local PID lock is reclaimed immediately.
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 424242, host: "host-a", createdAt: now.getTime(), nonce: "dead-nonce" }),
    );
    const deadReclaim = acquireUpdateLock(lockPath, now, {
      hostname: "host-a",
      isProcessAlive: () => false,
    });
    expect(deadReclaim).toBeDefined();
    deadReclaim!.release();

    // Live PID (e.g. owned by another user -> EPERM -> isProcessAlive=true) is NOT reclaimed while fresh.
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 424242, host: "host-a", createdAt: now.getTime(), nonce: "live-nonce" }),
    );
    expect(
      acquireUpdateLock(lockPath, now, {
        hostname: "host-a",
        isProcessAlive: () => true,
      }),
    ).toBeUndefined();

    // Lock from another host is NOT reclaimed based on local PID check while fresh.
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 424242, host: "other-host", createdAt: now.getTime(), nonce: "remote-nonce" }),
    );
    expect(
      acquireUpdateLock(lockPath, now, {
        hostname: "host-a",
        isProcessAlive: () => false,
      }),
    ).toBeUndefined();

    // Large backward clock jump (createdAt far in the future) is reclaimed cleanly.
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        host: "host-a",
        createdAt: now.getTime() + DEFAULT_LOCK_STALE_MS + 5_000,
        nonce: "future-nonce",
      }),
    );
    const clockReclaim = acquireUpdateLock(lockPath, now, { hostname: "host-a" });
    expect(clockReclaim).toBeDefined();
    clockReclaim!.release();

    // Empty/unparseable lockfile is protected during fresh grace window and reclaimed once stale.
    writeFileSync(lockPath, "");
    const mtime = new Date(now.getTime() - 50);
    utimesSync(lockPath, mtime, mtime);
    expect(acquireUpdateLock(lockPath, now, { staleMs: 100 })).toBeUndefined();

    const oldMtime = new Date(now.getTime() - 1_000);
    utimesSync(lockPath, oldMtime, oldMtime);
    const emptyReclaim = acquireUpdateLock(lockPath, now, { staleMs: 100 });
    expect(emptyReclaim).toBeDefined();
    emptyReclaim!.release();

    // Empty lockfile with far-future mtime (backward clock jump) is also reclaimed.
    writeFileSync(lockPath, "");
    const futureMtime = new Date(now.getTime() + 1_000);
    utimesSync(lockPath, futureMtime, futureMtime);
    const futureEmptyReclaim = acquireUpdateLock(lockPath, now, { staleMs: 100 });
    expect(futureEmptyReclaim).toBeDefined();
    futureEmptyReclaim!.release();
  });

  it("refuses symlinked lockfiles or parent directories and tolerates Windows EPERM/EBUSY and rename races", () => {
    const root = tempDir();
    const updatesDir = join(root, "cfg", "updates");
    mkdirSync(updatesDir, { recursive: true });
    const target = join(root, "target.lock");
    writeFileSync(target, "keep");
    const lockPath = join(updatesDir, "soltask.lock");
    symlinkSync(target, lockPath);

    const now = new Date("2026-12-06T12:00:00.000Z");
    expect(acquireUpdateLock(lockPath, now)).toBeUndefined();
    expect(readFileSync(target, "utf8")).toBe("keep");
    rmSync(lockPath);

    // Simulated Windows EPERM (STATUS_DELETE_PENDING) on openSync returns undefined without throwing.
    const epermErr = Object.assign(new Error("EPERM"), { code: "EPERM" });
    expect(
      acquireUpdateLock(lockPath, now, {
        fsOps: {
          openSync: () => {
            throw epermErr;
          },
        },
      }),
    ).toBeUndefined();

    // Simulated EBUSY on openSync returns undefined without throwing.
    const ebusyErr = Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    expect(
      acquireUpdateLock(lockPath, now, {
        fsOps: {
          openSync: () => {
            throw ebusyErr;
          },
        },
      }),
    ).toBeUndefined();

    // Atomic rename-reclaim race: if another contender already renamed the stale lock (ENOENT),
    // we return undefined WITHOUT unlinking the winner's new lockfile.
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 424242, host: "host-a", createdAt: now.getTime() - DEFAULT_LOCK_STALE_MS - 1, nonce: "old" }),
    );
    const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    expect(
      acquireUpdateLock(lockPath, now, {
        hostname: "host-a",
        fsOps: {
          renameSync: () => {
            throw enoent;
          },
        },
      }),
    ).toBeUndefined();
    expect(existsSync(lockPath)).toBe(true);

    // Read-only parent directory returns undefined cleanly without throwing.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const roRoot = join(root, "ro");
      mkdirSync(roRoot);
      chmodSync(roRoot, 0o500);
      try {
        expect(acquireUpdateLock(join(roRoot, "updates", "soltask.lock"), now)).toBeUndefined();
      } finally {
        chmodSync(roRoot, 0o700);
      }
    }
  });
});
