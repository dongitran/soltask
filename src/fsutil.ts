import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { CliError, EXIT_VALIDATION } from "./errors.js";
import { errorCode, errorMessage, isObject } from "./util.js";

// Some POSIX open(2) flags are undefined at runtime on Windows even when typed as numbers.
const fsConstants: Partial<typeof constants> = constants;
export const O_NOFOLLOW_SAFE = fsConstants.O_NOFOLLOW ?? 0;
export const O_NONBLOCK_SAFE = fsConstants.O_NONBLOCK ?? 0;

/** `lstat` that treats a missing path as `undefined` and rethrows every other failure. */
export function tryLstat(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

const WINDOWS_DEVICE_PREFIX = /^[\\/]{2}[.?][\\/]/;
const WINDOWS_READ_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[ \t]*(?:[.:]|$))/i;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const WIN32_RENAME_BACKOFF_MS: readonly number[] = [10, 20, 40, 80, 100];
const WIN32_TRANSIENT_RENAME_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);

/** Synchronously blocks for `ms` milliseconds using `Atomics.wait` (no-op for non-positive durations). */
export function sleepSync(ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) {
    return;
  }
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

/** True when `path` targets a Windows reserved device name or `\\.\` / `\\?\` namespace on `win32`. */
export function isWindowsDevicePath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  return (
    platform === "win32" &&
    (WINDOWS_DEVICE_PREFIX.test(path) || path.split(/[\\/]/).some((part) => WINDOWS_READ_DEVICE_NAME.test(part)))
  );
}

/** Reads at most `maxBytes` of UTF-8 text along with the open file descriptor's mode (zero TOCTOU race). */
export function readUtf8FileWithStat(
  path: string,
  maxBytes: number,
  platform: NodeJS.Platform = process.platform,
): { text: string; mode: number } {
  if (isWindowsDevicePath(path, platform)) {
    throw new CliError(`Refusing to read Windows device path: ${path}`, { exitCode: EXIT_VALIDATION });
  }
  const tooLarge = (): CliError => new CliError(`${path} exceeds the ${maxBytes}-byte limit.`, { exitCode: EXIT_VALIDATION });
  let content: Buffer;
  let mode: number;
  try {
    const fd = openSync(path, constants.O_RDONLY | O_NONBLOCK_SAFE);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        throw new CliError(`Expected a regular file: ${path}`, { exitCode: EXIT_VALIDATION });
      }
      if (stat.size > maxBytes) {
        throw tooLarge();
      }
      mode = stat.mode & 0o777;
      const buffer = Buffer.allocUnsafe(maxBytes + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const count = readSync(fd, buffer, offset, buffer.length - offset, null);
        if (count === 0) {
          break;
        }
        offset += count;
      }
      if (offset > maxBytes) {
        throw tooLarge();
      }
      content = buffer.subarray(0, offset);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    throw new CliError(`Could not read ${path}: ${errorMessage(err)}`);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(content).replace(/\r\n?/g, "\n");
    return { text, mode };
  } catch {
    throw new CliError(`${path} is not valid UTF-8.`, { exitCode: EXIT_VALIDATION });
  }
}

/** Reads at most `maxBytes` of UTF-8 text, accepting a byte order mark and normalizing line endings. */
export function readUtf8File(path: string, maxBytes: number, platform: NodeJS.Platform = process.platform): string {
  return readUtf8FileWithStat(path, maxBytes, platform).text;
}

export interface AtomicWriteOptions {
  /** Permission bits of the new file (ignored on Windows, which has ACLs instead). */
  fileMode: number;
  /** Permission bits for directories this call has to create. */
  dirMode?: number;
  /** Refuse when `path` already is a symbolic link. */
  refuseSymlink?: boolean;
  /** What the file is called in error messages, e.g. "config file". */
  label: string;
  /** Platform override for deterministic tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Rename implementation override for deterministic tests. */
  renameSync?: (oldPath: string, newPath: string) => void;
  /** Sleep implementation override for deterministic tests. */
  sleepMs?: (ms: number) => void;
}

function writeAll(fd: number, bytes: Buffer, fileMode: number): void {
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(fd, bytes, offset);
  }
  if (process.platform !== "win32") {
    fchmodSync(fd, fileMode);
  }
  fsyncSync(fd);
}

function renameWithWin32Retry(
  tmp: string,
  target: string,
  platform: NodeJS.Platform,
  renameFn: (oldPath: string, newPath: string) => void,
  sleepFn: (ms: number) => void,
): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameFn(tmp, target);
      return;
    } catch (err) {
      const code = errorCode(err);
      const delay =
        platform === "win32" && code !== undefined && WIN32_TRANSIENT_RENAME_CODES.has(code)
          ? WIN32_RENAME_BACKOFF_MS[attempt]
          : undefined;
      if (delay === undefined) {
        throw err;
      }
      sleepFn(delay);
    }
  }
}

/**
 * Writes `content` to a sibling temp file created exclusively with `fileMode`, then renames it over `path`.
 * A reader never sees a half-written file, and a symlink planted at `path` is refused when requested.
 */
export function writeFileAtomic(path: string, content: string | Buffer, options: AtomicWriteOptions): void {
  const dir = dirname(path);
  const platform = options.platform ?? process.platform;
  const renameFn = options.renameSync ?? renameSync;
  const sleepFn = options.sleepMs ?? sleepSync;
  let tmp: string | undefined;
  try {
    if (options.refuseSymlink === true && tryLstat(path)?.isSymbolicLink() === true) {
      throw new CliError(`Refusing to write through a symbolic link: ${path}`);
    }
    mkdirSync(dir, options.dirMode === undefined ? { recursive: true } : { recursive: true, mode: options.dirMode });
    tmp = join(dir, `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const fd = openSync(tmp, "wx", options.fileMode);
    try {
      writeAll(fd, bytes, options.fileMode);
    } finally {
      closeSync(fd);
    }
    renameWithWin32Retry(tmp, path, platform, renameFn, sleepFn);
    tmp = undefined;
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    throw new CliError(`Could not save ${options.label} ${path}: ${errorMessage(err)}`);
  } finally {
    if (tmp !== undefined) {
      try {
        unlinkSync(tmp);
      } catch {
        // The temp file is already gone; nothing is left to clean up.
      }
    }
  }
}

const MAX_LOCK_BYTES = 4096;

export interface LockMeta {
  pid?: number;
  host?: string;
  createdAt?: number;
  nonce?: string;
}

/** True when `pid` refers to a running process (treats `EPERM` as alive on POSIX/Windows). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) === "EPERM";
  }
}

/** Reads up to `maxBytes` of a regular file (optionally refusing symlinks); returns `undefined` on any failure. */
export function readBoundedBytes(filePath: string, maxBytes: number, refuseSymlink = false): Buffer | undefined {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    return undefined;
  }
  try {
    if (refuseSymlink && tryLstat(filePath)?.isSymbolicLink() === true) {
      return undefined;
    }
    const flags = constants.O_RDONLY | O_NONBLOCK_SAFE | (refuseSymlink ? O_NOFOLLOW_SAFE : 0);
    const fd = openSync(filePath, flags);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes) {
        return undefined;
      }
      const buf = Buffer.allocUnsafe(maxBytes + 1);
      let offset = 0;
      while (offset < buf.length) {
        const count = readSync(fd, buf, offset, buf.length - offset, null);
        if (count === 0) {
          break;
        }
        offset += count;
      }
      return offset > maxBytes ? undefined : Buffer.from(buf.subarray(0, offset));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** Reads up to `maxBytes` of a regular UTF-8 file (optionally refusing symlinks); returns `undefined` on any failure. */
export function readBoundedUtf8(filePath: string, maxBytes: number, refuseSymlink = false): string | undefined {
  return readBoundedBytes(filePath, maxBytes, refuseSymlink)?.toString("utf8");
}

/** Reads JSON lockfile metadata without following symlinks; returns `null` when missing, non-file, or malformed. */
export function readLockMeta(lockPath: string): LockMeta | null {
  const raw = readBoundedUtf8(lockPath, MAX_LOCK_BYTES, true);
  if (raw === undefined || raw.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed)) {
      return null;
    }
    return {
      ...(typeof parsed["pid"] === "number" ? { pid: parsed["pid"] } : {}),
      ...(typeof parsed["host"] === "string" ? { host: parsed["host"] } : {}),
      ...(typeof parsed["createdAt"] === "number" ? { createdAt: parsed["createdAt"] } : {}),
      ...(typeof parsed["nonce"] === "string" ? { nonce: parsed["nonce"] } : {}),
    };
  } catch {
    return null;
  }
}
