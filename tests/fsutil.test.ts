import { chmodSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliError, EXIT_VALIDATION } from "../src/errors.js";
import {
  isProcessAlive,
  isWindowsDevicePath,
  readBoundedBytes,
  readLockMeta,
  readUtf8File,
  readUtf8FileWithStat,
  sleepSync,
  tryLstat,
  writeFileAtomic,
} from "../src/fsutil.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-fsutil-"));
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

describe("fsutil", () => {
  it("handles tryLstat for existing and missing paths", () => {
    const dir = tempDir();
    expect(tryLstat(join(dir, "missing"))).toBeUndefined();
    const file = join(dir, "a.txt");
    writeFileSync(file, "ok");
    expect(tryLstat(file)?.isFile()).toBe(true);
  });

  it("reads bounded UTF-8 files (with fstat mode) and rejects oversized, directory, device, or invalid UTF-8 inputs", () => {
    const dir = tempDir();
    const file = join(dir, "ok.txt");
    writeFileSync(file, "\uFEFFline1\r\nline2\rline3");
    if (process.platform !== "win32") {
      chmodSync(file, 0o600);
    }
    const withStat = readUtf8FileWithStat(file, 1024);
    expect(withStat.text).toBe("line1\nline2\nline3");
    if (process.platform !== "win32") {
      expect(withStat.mode).toBe(0o600);
    }
    expect(readUtf8File(file, 1024)).toBe("line1\nline2\nline3");

    const big = join(dir, "big.txt");
    writeFileSync(big, "x".repeat(100));
    try {
      readUtf8File(big, 10);
      expect.unreachable("should fail size check");
    } catch (err) {
      expect((err as CliError).exitCode).toBe(EXIT_VALIDATION);
    }

    const badUtf8 = join(dir, "bad.bin");
    writeFileSync(badUtf8, Buffer.from([0xff, 0xfe, 0xfd]));
    expect(() => readUtf8File(badUtf8, 100)).toThrow(/valid UTF-8/);

    expect(() => readUtf8File(dir, 100)).toThrow(/regular file/);
    expect(() => readUtf8File(join(dir, "nope.txt"), 100)).toThrow(/Could not read/);

    // On win32, reserved Windows device names and \\.\ / \\?\ prefixes are rejected before openSync
    for (const devPath of [
      "CON",
      "prn.txt",
      "C:\\folder\\AUX",
      "C:\\folder\\NUL.json",
      "COM1",
      "COM9:",
      "LPT1.log",
      "LPT9",
      "\\\\.\\COM1",
      "\\\\?\\C:\\temp\\ok.txt",
      "//./PhysicalDrive0",
    ]) {
      try {
        readUtf8File(devPath, 100, "win32");
        expect.unreachable(`expected ${devPath} to be rejected on win32`);
      } catch (err) {
        expect(err).toBeInstanceOf(CliError);
        expect((err as CliError).exitCode).toBe(EXIT_VALIDATION);
        expect((err as CliError).message).toContain("Windows device");
      }
    }
  });

  it("writes files atomically with mode and symlink refusal", () => {
    const dir = tempDir();
    const target = join(dir, "nested", "secret.json");
    writeFileAtomic(target, '{"ok":true}\n', { fileMode: 0o600, dirMode: 0o700, refuseSymlink: true, label: "config" });
    expect(readFileSync(target, "utf8")).toBe('{"ok":true}\n');
    if (process.platform !== "win32") {
      expect(statSync(target).mode & 0o777).toBe(0o600);
    }

    // Refuses symlink when refuseSymlink is true.
    const link = join(dir, "sym.json");
    symlinkSync(target, link);
    expect(() => writeFileAtomic(link, "{}", { fileMode: 0o600, refuseSymlink: true, label: "config" })).toThrow(/symbolic link/);
  });

  it("checks process liveness and reads lock metadata safely", () => {
    const dir = tempDir();
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(999_999_999)).toBe(false);

    const lockPath = join(dir, "app.lock");
    expect(readLockMeta(lockPath)).toBeNull();

    writeFileSync(lockPath, "");
    expect(readLockMeta(lockPath)).toBeNull();

    writeFileSync(lockPath, "not-json");
    expect(readLockMeta(lockPath)).toBeNull();

    writeFileSync(lockPath, "[]");
    expect(readLockMeta(lockPath)).toBeNull();

    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, host: "test-host", createdAt: 1234, nonce: "abc", extra: true }),
    );
    expect(readLockMeta(lockPath)).toEqual({ pid: process.pid, host: "test-host", createdAt: 1234, nonce: "abc" });

    // Non-regular file (directory) and symlink return null.
    expect(readLockMeta(dir)).toBeNull();
    const link = join(dir, "link.lock");
    symlinkSync(lockPath, link);
    if (process.platform !== "win32") {
      expect(readLockMeta(link)).toBeNull();
    }
  });

  it("identifies Windows reserved device paths only on win32", () => {
    for (const devPath of [
      "CON",
      "prn.txt",
      "C:\\folder\\AUX",
      "C:\\folder\\NUL.json",
      "COM1",
      "COM9:",
      "LPT1.log",
      "\\\\.\\COM1",
      "\\\\?\\C:\\temp\\ok.txt",
      "//./PhysicalDrive0",
    ]) {
      expect(isWindowsDevicePath(devPath, "win32"), devPath).toBe(true);
      expect(isWindowsDevicePath(devPath, "linux"), devPath).toBe(false);
      expect(isWindowsDevicePath(devPath, "darwin"), devPath).toBe(false);
    }
    for (const okPath of ["C:\\work\\profile\\.config", "C:\\work\\console.txt", "/opt/aux_dir/file.md"]) {
      expect(isWindowsDevicePath(okPath, "win32"), okPath).toBe(false);
    }
  });

  it("supports sleepSync for non-positive and short positive durations", () => {
    expect(() => sleepSync(0)).not.toThrow();
    expect(() => sleepSync(-10)).not.toThrow();
    expect(() => sleepSync(2)).not.toThrow();
  });

  it("reads bounded raw bytes with size limits and optional symlink refusal", () => {
    const dir = tempDir();
    const binPath = join(dir, "sample.bin");
    const payload = Buffer.from([0x00, 0xff, 0xfe, 0x41, 0x0a]);
    writeFileSync(binPath, payload);

    expect(readBoundedBytes(binPath, payload.length)).toEqual(payload);
    expect(readBoundedBytes(binPath, payload.length - 1)).toBeUndefined();
    expect(readBoundedBytes(join(dir, "missing.bin"), 64)).toBeUndefined();
    expect(readBoundedBytes(dir, 64)).toBeUndefined();

    const linkPath = join(dir, "link.bin");
    symlinkSync(binPath, linkPath);
    expect(readBoundedBytes(linkPath, 64, false)).toEqual(payload);
    expect(readBoundedBytes(linkPath, 64, true)).toBeUndefined();
  });

  it("writes Buffer payloads atomically and retries transient Windows NTFS rename errors", () => {
    const dir = tempDir();
    const binTarget = join(dir, "raw.bin");
    const rawBytes = Buffer.from([0x23, 0x20, 0x53, 0x4b, 0x49, 0x4c, 0x4c, 0x0a]);
    writeFileAtomic(binTarget, rawBytes, { fileMode: 0o644, dirMode: 0o755, refuseSymlink: true, label: "skill file" });
    expect(readFileSync(binTarget)).toEqual(rawBytes);

    // Simulated win32 transient EPERM -> EBUSY -> EACCES clears on 4th attempt
    const retryTarget = join(dir, "retry-ok.txt");
    const delays: number[] = [];
    const transientCodes = ["EPERM", "EBUSY", "EACCES"];
    let calls = 0;
    writeFileAtomic(retryTarget, Buffer.from("updated\n", "utf8"), {
      fileMode: 0o644,
      label: "skill file",
      platform: "win32",
      sleepMs: (ms) => {
        delays.push(ms);
      },
      renameSync: (from, to) => {
        const code = transientCodes[calls];
        calls += 1;
        if (code !== undefined) {
          const err = new Error(`transient ${code}`) as NodeJS.ErrnoException;
          err.code = code;
          throw err;
        }
        renameSync(from, to);
      },
    });
    expect(calls).toBe(4);
    expect(delays).toEqual([10, 20, 40]);
    expect(readFileSync(retryTarget, "utf8")).toBe("updated\n");
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // Exhausted retries on win32 sleep all 5 backoffs, throw CliError, and clean up orphan .tmp
    const exhaustTarget = join(dir, "retry-exhaust.txt");
    const exhaustDelays: number[] = [];
    let exhaustCalls = 0;
    expect(() =>
      writeFileAtomic(exhaustTarget, "never", {
        fileMode: 0o644,
        label: "skill file",
        platform: "win32",
        sleepMs: (ms) => {
          exhaustDelays.push(ms);
        },
        renameSync: () => {
          exhaustCalls += 1;
          const err = new Error("locked") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        },
      }),
    ).toThrow(CliError);
    expect(exhaustCalls).toBe(6);
    expect(exhaustDelays).toEqual([10, 20, 40, 80, 100]);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // Non-transient error on win32 fails immediately without sleeping
    const nonTransientDelays: number[] = [];
    let nonTransientCalls = 0;
    expect(() =>
      writeFileAtomic(join(dir, "exdev.txt"), "x", {
        fileMode: 0o644,
        label: "skill file",
        platform: "win32",
        sleepMs: (ms) => {
          nonTransientDelays.push(ms);
        },
        renameSync: () => {
          nonTransientCalls += 1;
          const err = new Error("cross-device") as NodeJS.ErrnoException;
          err.code = "EXDEV";
          throw err;
        },
      }),
    ).toThrow(CliError);
    expect(nonTransientCalls).toBe(1);
    expect(nonTransientDelays).toEqual([]);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // Transient code on POSIX does not retry
    const posixDelays: number[] = [];
    let posixCalls = 0;
    expect(() =>
      writeFileAtomic(join(dir, "posix.txt"), "x", {
        fileMode: 0o644,
        label: "skill file",
        platform: "linux",
        sleepMs: (ms) => {
          posixDelays.push(ms);
        },
        renameSync: () => {
          posixCalls += 1;
          const err = new Error("eperm") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        },
      }),
    ).toThrow(CliError);
    expect(posixCalls).toBe(1);
    expect(posixDelays).toEqual([]);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
