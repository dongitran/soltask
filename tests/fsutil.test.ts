import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliError, EXIT_CONFLICT, EXIT_VALIDATION } from "../src/errors.js";
import {
  checkOutputPath,
  readUtf8File,
  resolveOutputPath,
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

  it("validates resolveOutputPath and checkOutputPath against traversal, devices, and symlinks", () => {
    const dir = tempDir();
    expect(resolveOutputPath(dir, "sub/out.txt")).toBe(join(dir, "sub", "out.txt"));
    expect(() => resolveOutputPath(dir, "../escape.txt")).toThrow(CliError);
    expect(() => resolveOutputPath(dir, "")).toThrow(CliError);
    expect(() => resolveOutputPath(dir, "dir/")).toThrow(CliError);

    expect(checkOutputPath(join(dir, "fresh.txt"), dir)).toBeUndefined();
    const existing = join(dir, "existing.txt");
    writeFileSync(existing, "hi");
    expect(checkOutputPath(existing, dir)?.isFile()).toBe(true);

    expect(() => checkOutputPath(`${dir}/../x.txt`, dir)).toThrow(/Unsafe output path/);
    expect(() => checkOutputPath(join(dir, "CON.txt"), dir)).toThrow(/Unsafe output path/);
    expect(() => checkOutputPath(join(dir, "bad?.txt"), dir)).toThrow(/Unsafe output path/);
    expect(() => checkOutputPath(join(dir, "trail."), dir)).toThrow(/Unsafe output path/);

    const subDir = join(dir, "subdir");
    mkdirSync(subDir);
    expect(() => checkOutputPath(subDir, dir)).toThrow(/not a regular file/);
    expect(() => checkOutputPath(join(existing, "child.txt"), dir)).toThrow(/not a directory/);

    const link = join(dir, "link.txt");
    symlinkSync(existing, link);
    expect(() => checkOutputPath(link, dir)).toThrow(/symbolic link/);
  });

  it("reads bounded UTF-8 files and rejects oversized, directory, or invalid UTF-8 inputs", () => {
    const dir = tempDir();
    const file = join(dir, "ok.txt");
    writeFileSync(file, "\uFEFFline1\r\nline2\rline3");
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

  it("writes files atomically with mode, exclusive mode, and symlink refusal", () => {
    const dir = tempDir();
    const target = join(dir, "nested", "secret.json");
    writeFileAtomic(target, '{"ok":true}\n', { fileMode: 0o600, dirMode: 0o700, refuseSymlink: true, label: "config" });
    expect(readFileSync(target, "utf8")).toBe('{"ok":true}\n');
    if (process.platform !== "win32") {
      expect(statSync(target).mode & 0o777).toBe(0o600);
    }

    // Exclusive write succeeds when absent and fails with EXIT_CONFLICT when present.
    const excl = join(dir, "only-once.txt");
    writeFileAtomic(excl, "v1", { fileMode: 0o600, exclusive: true, label: "output" });
    expect(readFileSync(excl, "utf8")).toBe("v1");
    try {
      writeFileAtomic(excl, "v2", { fileMode: 0o600, exclusive: true, label: "output" });
      expect.unreachable("should fail EEXIST");
    } catch (err) {
      expect((err as CliError).exitCode).toBe(EXIT_CONFLICT);
    }

    // Refuses symlink when refuseSymlink is true.
    const link = join(dir, "sym.json");
    symlinkSync(target, link);
    expect(() => writeFileAtomic(link, "{}", { fileMode: 0o600, refuseSymlink: true, label: "config" })).toThrow(/symbolic link/);
  });
});
