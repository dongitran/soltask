import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliError, EXIT_VALIDATION } from "../src/errors.js";
import {
  isProcessAlive,
  readLockMeta,
  readUtf8File,
  readUtf8FileWithStat,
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
});
