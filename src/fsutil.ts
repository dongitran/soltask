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
import { errorCode, errorMessage } from "./util.js";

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

/** Reads at most `maxBytes` of UTF-8 text along with the open file descriptor's mode (zero TOCTOU race). */
export function readUtf8FileWithStat(
  path: string,
  maxBytes: number,
  platform: NodeJS.Platform = process.platform,
): { text: string; mode: number } {
  if (
    platform === "win32" &&
    (WINDOWS_DEVICE_PREFIX.test(path) || path.split(/[\\/]/).some((part) => WINDOWS_READ_DEVICE_NAME.test(part)))
  ) {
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

/**
 * Writes `content` to a sibling temp file created exclusively with `fileMode`, then renames it over `path`.
 * A reader never sees a half-written file, and a symlink planted at `path` is refused when requested.
 */
export function writeFileAtomic(path: string, content: string, options: AtomicWriteOptions): void {
  const dir = dirname(path);
  let tmp: string | undefined;
  try {
    if (options.refuseSymlink === true && tryLstat(path)?.isSymbolicLink() === true) {
      throw new CliError(`Refusing to write through a symbolic link: ${path}`);
    }
    mkdirSync(dir, options.dirMode === undefined ? { recursive: true } : { recursive: true, mode: options.dirMode });
    tmp = join(dir, `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
    const bytes = Buffer.from(content, "utf8");
    const fd = openSync(tmp, "wx", options.fileMode);
    try {
      writeAll(fd, bytes, options.fileMode);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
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
